import type { OpenClawPluginApi } from "wednesdayai/plugin-sdk";
import { readToken, type TodosShohinConfig } from "../config.ts";
import type { ShohinCall } from "../shohin-client.ts";
import type { ReadPdf } from "./files.ts";
import { createRunRecords, type RunRecords } from "./records.ts";
import type { TaskGuide } from "./prompts.ts";
import { errorKind, TIMING, workOnStart, type RunOwnTask, type Timing } from "./run.ts";
import { readTaskRunSettings, type TaskRunSettings } from "./settings.ts";
import {
  createStartsClient,
  isRecord,
  type ReadyStart,
  type StartsClient,
} from "./starts-client.ts";

const POLL_MS = 60_000;
/** Goes on with work that already counted, so `maxPerDay` never holds it back. */
const FOLLOW_ON = new Set(["answered", "questions-approved", "questions-declined"]);

export type TaskRunPoller = { start: () => void; stop: () => Promise<void> };

export function createTaskRunPoller(params: {
  shohin: TodosShohinConfig;
  settings: () => TaskRunSettings;
  call: ShohinCall;
  runOwnTask: RunOwnTask | undefined;
  /** Whether WednesdayAI takes work now. It doesn't while it starts up or is about to restart. */
  isReady: () => Promise<boolean>;
  readPdf: ReadPdf;
  records: RunRecords;
  log: { info: (message: string) => void; warn: (message: string) => void };
  timing?: Timing;
  pollMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): TaskRunPoller {
  const { shohin, log, records } = params;
  const env = params.env ?? process.env;
  const clients = new Map<string, StartsClient>();
  /** Agents Shohin was last told are taking work, or not. */
  const told = new Map<string, boolean>();
  const lastProblem = new Map<string, string>();
  let memberIds = new Map<string, string>();
  let current:
    | {
        controller: AbortController;
        web: AbortController;
        agentId: string;
        /** Unset while a start is refused because its owner isn't allowed. */
        person: string | undefined;
        done: Promise<void>;
      }
    | undefined;
  let timer: NodeJS.Timeout | undefined;
  let watch: NodeJS.Timeout | undefined;
  let ticking: Promise<void> | undefined;
  let closed = false;

  function clientFor(agentId: string): StartsClient {
    let client = clients.get(agentId);
    if (!client) {
      client = createStartsClient({
        baseUrl: shohin.baseUrl,
        token: () => readToken(shohin.agents[agentId], env),
        ...(shohin.timeoutMs === undefined ? {} : { timeoutMs: shohin.timeoutMs }),
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      });
      clients.set(agentId, client);
    }
    return client;
  }

  /** The people whose Shohin member started this. Throws when Shohin can't say who is who. */
  async function personOf(memberId: string): Promise<string | undefined> {
    const find = () =>
      Object.entries(shohin.people).find(([, { email }]) => memberIds.get(email) === memberId)?.[0];
    if (!find()) {
      const listed = await params.call(readToken(shohin.service, env), "list_assignees", {});
      if (!listed.ok || !Array.isArray(listed.data) || listed.data.length === 0) {
        throw new Error("no members");
      }
      memberIds = new Map(
        listed.data.flatMap((entry: unknown) =>
          isRecord(entry) && typeof entry.id === "string" && typeof entry.email === "string"
            ? [[entry.email.toLowerCase(), entry.id] as const]
            : [],
        ),
      );
    }
    return find();
  }

  async function guideOf(agentId: string, taskId: string): Promise<TaskGuide | null> {
    const found = await params.call(readToken(shohin.agents[agentId], env), "get_task", { taskId });
    if (!found.ok || !isRecord(found.data)) {
      throw new Error("no task");
    }
    const { guide } = found.data;
    return isRecord(guide) && typeof guide.id === "string" && typeof guide.title === "string"
      ? { id: guide.id, title: guide.title }
      : null;
  }

  function problem(agentId: string, text: string | undefined) {
    // A Shohin that stays away would otherwise fill the log, once a minute.
    if (text && lastProblem.get(agentId) !== text) {
      log.warn(`todos-shohin: looking for started tasks for ${agentId}: ${text}`);
    }
    if (text) {
      lastProblem.set(agentId, text);
    } else {
      lastProblem.delete(agentId);
    }
  }

  async function begin(
    agentId: string,
    start: ReadyStart,
    settings: TaskRunSettings,
    runOwnTask: RunOwnTask,
  ) {
    const person = await personOf(start.ownerMemberId);
    if (closed || !(await params.isReady())) {
      return;
    }
    const allowed = person && settings.peopleByAgent.get(agentId)?.includes(person);
    const controller = new AbortController();
    const web = new AbortController();
    const done = workOnStart({
      deps: {
        client: clientFor(agentId),
        runOwnTask,
        readPdf: params.readPdf,
        records,
        ...(shohin.guideAgents?.includes(agentId)
          ? { guideOf: (taskId: string) => guideOf(agentId, taskId) }
          : {}),
        log,
        timing: params.timing ?? TIMING,
      },
      settings,
      agentId,
      person: allowed ? person : undefined,
      start,
      signal: controller.signal,
      webSignal: web.signal,
    }).finally(() => {
      current = undefined;
    });
    current = { controller, web, agentId, person: allowed ? person : undefined, done };
  }

  async function lookFor(agentId: string, settings: TaskRunSettings): Promise<void> {
    const { runOwnTask } = params;
    const takesWork = settings.enabled && runOwnTask !== undefined;
    const full =
      settings.maxPerDay !== undefined &&
      (await records.newWorkToday(agentId)) >= settings.maxPerDay;
    const accepting = takesWork && !full;
    const starts = await clientFor(agentId).list({
      accepting,
      webAccepting: accepting && settings.researchAgent !== undefined,
      ...(accepting
        ? {}
        : {
            reason: takesWork
              ? "That's all for today. You can start more work tomorrow."
              : "Working on your tasks is switched off right now.",
          }),
    });
    told.set(agentId, accepting);
    if (!takesWork || current || closed || !(await params.isReady())) {
      return;
    }
    const next = starts.find((start) => accepting || FOLLOW_ON.has(start.reason));
    if (next) {
      await begin(agentId, next, settings, runOwnTask);
    }
  }

  async function tick(): Promise<void> {
    const settings = params.settings();
    await records.dropOldResearch();
    const agentIds = new Set([...settings.peopleByAgent.keys(), ...told.keys()]);
    for (const agentId of agentIds) {
      const on = settings.enabled && settings.peopleByAgent.has(agentId);
      // Off is said once. Without a `taskRuns` block Shohin is never called at all.
      if (!on && (told.get(agentId) === false || !(settings.configured || told.has(agentId)))) {
        continue;
      }
      try {
        await lookFor(agentId, on ? settings : { ...settings, enabled: false });
        problem(agentId, undefined);
      } catch (error) {
        problem(agentId, errorKind(error));
      }
    }
  }

  function runTick() {
    ticking ??= tick()
      .catch((error: unknown) => log.warn(`todos-shohin: ${errorKind(error)}`))
      .finally(() => {
        ticking = undefined;
      });
  }

  return {
    start() {
      closed = false;
      timer = setInterval(runTick, params.pollMs ?? POLL_MS);
      timer.unref();
      // The off switch also ends the run that is going on.
      watch = setInterval(
        () => {
          if (current) {
            const settings = params.settings();
            const { agentId, person } = current;
            const allowed = !person || settings.peopleByAgent.get(agentId)?.includes(person);
            if (!settings.enabled || !allowed) {
              current.controller.abort();
            }
            if (!settings.researchAgent) {
              current.web.abort();
            }
          }
        },
        (params.timing ?? TIMING).checkMs,
      );
      watch.unref();
      runTick();
    },
    async stop() {
      closed = true;
      clearInterval(timer);
      clearInterval(watch);
      current?.controller.abort();
      // A start that was being claimed just now ends here as well.
      await ticking;
      current?.controller.abort();
      await current?.done;
    },
  };
}

/** Wires the poller to WednesdayAI. Does nothing until an operator adds `taskRuns` and the grant. */
export function registerTaskRuns(
  api: OpenClawPluginApi,
  shohin: TodosShohinConfig,
  call: ShohinCall,
  readPdf: ReadPdf,
): void {
  let poller: TaskRunPoller | undefined;
  api.registerService({
    id: "todos-shohin-task-runs",
    start(ctx) {
      const sessions = api.runtime.sessions as
        | { runOwnTask?: RunOwnTask; canRunOwnTask?: () => Promise<boolean> }
        | undefined;
      // Without a way to ask, a start could be claimed too early and lost.
      const isReady = sessions?.canRunOwnTask?.bind(sessions);
      const runOwnTask = isReady && sessions?.runOwnTask?.bind(sessions);
      const settings = () =>
        readTaskRunSettings(api.runtime.config.loadConfig().plugins?.entries?.[api.id], shohin);
      if (settings().enabled && !runOwnTask) {
        api.logger.warn("todos-shohin: taskRuns needs a newer WednesdayAI (SDK contract 2.119)");
      }
      poller = createTaskRunPoller({
        shohin,
        settings,
        call,
        runOwnTask,
        isReady: isReady ?? (async () => false),
        readPdf,
        records: createRunRecords(ctx.stateDir),
        log: api.logger,
      });
      poller.start();
    },
    async stop() {
      // The gateway waits for this, so a Shohin that doesn't answer must not hold up a restart.
      await Promise.race([poller?.stop(), new Promise((done) => setTimeout(done, 3_000).unref())]);
    },
  });
}
