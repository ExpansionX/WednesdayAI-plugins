import { randomUUID } from "node:crypto";
import { openFiles, type OpenedFiles, type ReadPdf } from "./files.ts";
import { GUIDES_TOOL_NAME } from "../guides.ts";
import { researchPrompt, taskPrompt, type TaskGuide } from "./prompts.ts";
import { fingerprint, type Research, type RunRecords, type WebPage } from "./records.ts";
import { PAGE_CHARS, withoutMarkdown } from "./quotes.ts";
import { retrying } from "./retry.ts";
import type { TaskRunSettings } from "./settings.ts";
import {
  isRecord,
  StartRefusedError,
  type ClaimedStart,
  type FailPart,
  type ReadyStart,
  type StartsClient,
} from "./starts-client.ts";
import { createRunTools, openRunTools, type TaskToolName } from "./tools.ts";

// One start, from claim to handover. Private files and the web are never in the same model run:
//   read      the agent with the task, its files and its memory of the owner; no web
//   research  a sealed helper with only the questions the owner approved
//   write     the agent again, with what the helper found; no web

export type ToolCallEnd = { toolName: string; args: unknown; result: unknown; isError: boolean };

/** `api.runtime.sessions.runOwnTask` (WednesdayAI SDK contract 2.119). */
export type RunOwnTask = (params: {
  agentId: string;
  person?: string;
  prompt: string;
  tools: string[];
  timeoutMs: number;
  signal?: AbortSignal;
  onSession?: (session: { sessionKey: string; runId: string }) => void;
  onToolCallEnd?: (call: ToolCallEnd) => void;
}) => Promise<{ ok: true; text: string } | { ok: false; reason: string }>;

export type Timing = {
  /** How often the start is checked, which also renews its lease. */
  checkMs: number;
  /** Without an answer from Shohin for this long, the run stops. */
  lostMs: number;
  agentMs: number;
  researchMs: number;
  retryMs: number;
};

export const TIMING: Timing = {
  checkMs: 10_000,
  lostMs: 60_000,
  agentMs: 10 * 60_000,
  researchMs: 20 * 60_000,
  retryMs: 1_000,
};

export type RunDeps = {
  client: StartsClient;
  runOwnTask: RunOwnTask;
  readPdf: ReadPdf;
  records: RunRecords;
  /** Looks up the task's published guide. Only there for an agent in `guideAgents`. */
  guideOf?: (taskId: string) => Promise<TaskGuide | null>;
  log: { info: (message: string) => void; warn: (message: string) => void };
  timing: Timing;
};

/** Why a run stopped. `over`: Shohin ended it, so there is nothing left to tell Shohin. */
type StopReason = "over" | "lost" | "switched-off";

const MAX_RESEARCH_PAGES = 40;
const MAX_ANSWER_CHARS = 30_000;

/** Errors can quote private text, so a log line gets only their kind. */
export function errorKind(error: unknown): string {
  if (error instanceof StartRefusedError) {
    return error.message;
  }
  return error instanceof Error ? error.name : typeof error;
}

function keepLease(params: {
  deps: RunDeps;
  startId: string;
  runKey: string;
  stop: (reason: StopReason) => void;
}): () => void {
  const { deps, startId, runKey, stop } = params;
  let lastAnswer = Date.now();
  let checking = false;
  const timer = setInterval(() => {
    if (Date.now() - lastAnswer > deps.timing.lostMs) {
      stop("lost");
      return;
    }
    if (checking) {
      return;
    }
    checking = true;
    deps.client
      .check(startId, runKey)
      .then(
        (valid) => {
          lastAnswer = Date.now();
          if (!valid) {
            stop("over");
          }
        },
        (error: unknown) => {
          if (error instanceof StartRefusedError && error.over) {
            stop("over");
          }
        },
      )
      .finally(() => {
        checking = false;
      });
  }, deps.timing.checkMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Plain text of a web_fetch title, without WednesdayAI's marks around outside content. */
function plainTitle(value: unknown): string {
  return typeof value !== "string"
    ? ""
    : value
        .slice(0, 2000)
        .replace(/<<<[^>]*>>>/g, "")
        .replace(/^Source: .*$/m, "")
        .replace(/^---$/m, "")
        .replace(/\s+/g, " ")
        .trim();
}

function openedPages(call: ToolCallEnd): WebPage[] {
  const details = isRecord(call.result) ? call.result.details : undefined;
  if (call.toolName !== "web_fetch" || call.isError || !isRecord(details)) {
    return [];
  }
  const text =
    typeof details.text === "string" ? withoutMarkdown(details.text.slice(0, PAGE_CHARS)) : "";
  const readAt =
    typeof details.fetchedAt === "string" ? details.fetchedAt : new Date().toISOString();
  const urls = [details.finalUrl, details.url].filter(
    (url): url is string =>
      typeof url === "string" && url.startsWith("https://") && url.length <= 2000,
  );
  return text
    ? [...new Set(urls)].map((url) => ({ url, title: plainTitle(details.title), text, readAt }))
    : [];
}

const FAILED: Record<string, string> = {
  timeout: "it took too long",
  busy: "another run was still going",
  not_permitted: "it isn't allowed for this person and agent",
  unknown_person: "it isn't allowed for this person and agent",
  unavailable: "WednesdayAI was restarting",
};

/**
 * Works on one start. It never throws: whatever happens is told to Shohin when Shohin still
 * listens, and written to the run record.
 */
export async function workOnStart(params: {
  deps: RunDeps;
  settings: TaskRunSettings;
  agentId: string;
  /** The owner, when this agent may work for them. */
  person: string | undefined;
  start: ReadyStart;
  /** Aborts when runs are switched off or the gateway stops. */
  signal: AbortSignal;
  /** Aborts when only web research is switched off: the report is still written. */
  webSignal: AbortSignal;
}): Promise<void> {
  const { deps, settings, agentId, person, start } = params;
  const { client, log, records, timing } = deps;
  const { startId } = start;
  // One id for every try: a repeated claim gets the same answer, so a lost reply is no problem.
  const claimId = randomUUID();
  let claimed: ClaimedStart;
  try {
    claimed = await retrying(() => client.claim(start, claimId), timing.retryMs);
  } catch (error) {
    log.warn(`todos-shohin: start ${startId} was not claimed: ${errorKind(error)}`);
    return;
  }
  const { runKey } = claimed;

  let stopped: StopReason | undefined;
  const controller = new AbortController();
  const stop = (reason: StopReason) => {
    stopped ??= reason;
    controller.abort();
  };
  const switchedOff = () => stop("switched-off");
  params.signal.addEventListener("abort", switchedOff, { once: true });
  if (params.signal.aborted) {
    switchedOff();
  }
  const endLease = keepLease({ deps, startId, runKey, stop });

  let part: FailPart = "read";
  const fail = async (message: string) => {
    log.warn(`todos-shohin: start ${startId} failed in part ${part}`);
    await retrying(() => client.fail(startId, runKey, part, message.slice(0, 500)), timing.retryMs);
  };

  async function runPart(input: {
    prompt: string;
    tools: string[];
    agentId: string;
    person?: string;
    timeoutMs: number;
    signal?: AbortSignal;
    onSession?: (sessionKey: string) => void;
    onToolCallEnd?: (call: ToolCallEnd) => void;
  }) {
    const began = Date.now();
    const used: Record<string, number> = {};
    const result = await deps
      .runOwnTask({
        agentId: input.agentId,
        ...(input.person ? { person: input.person } : {}),
        prompt: input.prompt,
        tools: input.tools,
        timeoutMs: input.timeoutMs,
        signal: input.signal
          ? AbortSignal.any([controller.signal, input.signal])
          : controller.signal,
        onSession: ({ sessionKey }) => input.onSession?.(sessionKey),
        onToolCallEnd: (call) => {
          used[call.toolName] = (used[call.toolName] ?? 0) + 1;
          input.onToolCallEnd?.(call);
        },
      })
      .catch((error: unknown) => {
        log.warn(`todos-shohin: start ${startId} part ${part} threw: ${errorKind(error)}`);
        return { ok: false as const, reason: "failed" };
      });
    const ended = result.ok ? "finished" : (stopped ?? result.reason);
    log.info(`todos-shohin: start ${startId} part ${part}: ${ended}`);
    await records
      .add({
        at: new Date(began).toISOString(),
        startId,
        agentId,
        part,
        reason: claimed.reason,
        ended,
        ms: Date.now() - began,
        tools: used,
        input: fingerprint(input.prompt),
      })
      .catch((error: unknown) => {
        log.warn(`todos-shohin: the run record was not saved: ${errorKind(error)}`);
      });
    return result;
  }

  async function doResearch(
    approval: NonNullable<ClaimedStart["webApproval"]>,
    researchAgent: string,
  ): Promise<{ research?: Research; problem?: string }> {
    part = "research";
    const questions = approval.questions.map((question) => question.text);
    client
      .note(startId, runKey, randomUUID(), "The approved questions are being looked up now.")
      .catch(() => undefined);
    const pages = new Map<string, WebPage>();
    const result = await runPart({
      agentId: researchAgent,
      prompt: researchPrompt(questions),
      tools: ["web_search", "web_fetch"],
      timeoutMs: timing.researchMs,
      signal: params.webSignal,
      onToolCallEnd: (call) => {
        for (const page of openedPages(call)) {
          if (pages.size < MAX_RESEARCH_PAGES || pages.has(page.url)) {
            pages.set(page.url, page);
          }
        }
      },
    });
    if (params.webSignal.aborted) {
      return { problem: "Web research was switched off before it finished." };
    }
    if (!result.ok || !result.text.trim()) {
      const why = result.ok
        ? "it found nothing"
        : (FAILED[result.reason] ?? "something went wrong");
      return { problem: `Web research failed: ${why}.` };
    }
    const research: Research = {
      approvalId: approval.approvalId,
      foundAt: new Date().toISOString(),
      questions,
      answer: result.text.slice(0, MAX_ANSWER_CHARS),
      pages: [...pages.values()],
    };
    return { research };
  }

  try {
    if (!person) {
      await fail("This agent isn't set up to work on your tasks yet.");
      return;
    }
    const files: OpenedFiles = await openFiles({
      client,
      startId,
      runKey,
      files: claimed.files,
      readPdf: deps.readPdf,
      signal: controller.signal,
      retryMs: timing.retryMs,
    });

    // An answer or a send-back goes on from the earlier research. An edit starts afresh.
    let research =
      claimed.previousStartId && claimed.reason !== "edited"
        ? await records.loadResearch(claimed.previousStartId)
        : undefined;
    let problem: string | undefined;
    const approval = claimed.webApproval;
    if (approval && research?.approvalId !== approval.approvalId) {
      const found = settings.researchAgent
        ? await doResearch(approval, settings.researchAgent)
        : { problem: "Web research is switched off." };
      research = found.research ?? research;
      problem = found.problem;
    }
    // Without an answer the work still goes on: the agent can look for the guide itself.
    const guide = await deps.guideOf?.(start.taskId).catch((error: unknown) => {
      log.warn(`todos-shohin: start ${startId}: its guide was not looked up: ${errorKind(error)}`);
      return "could not be looked up" as const;
    });
    controller.signal.throwIfAborted();
    if (research) {
      await records.saveResearch(startId, research);
    }

    const writing = Boolean(approval) || claimed.reason === "questions-declined";
    part = writing ? "write" : "read";
    const canAskToSearch = !writing && settings.researchAgent !== undefined;
    const allowed: TaskToolName[] = [
      ...(files.files.length > 0 ? (["task_read_file"] as const) : []),
      "task_note",
      "task_ask_owner",
      ...(canAskToSearch ? (["task_suggest_web_questions"] as const) : []),
      "task_submit_report",
    ];
    const run = createRunTools({
      allowed,
      files,
      reportContext: {
        files,
        ...(research ? { research } : {}),
        ...(problem ? { incomplete: { part: "research", message: problem } } : {}),
      },
      handover: {
        note: (noteId, body) =>
          retrying(() => client.note(startId, runKey, noteId, body), timing.retryMs),
        question: (question) =>
          retrying(() => client.question(startId, runKey, question), timing.retryMs),
        webQuestions: (questions) =>
          retrying(() => client.webQuestions(startId, runKey, questions), timing.retryMs),
        report: (report) => retrying(() => client.report(startId, runKey, report), timing.retryMs),
      },
      onEnded: endLease,
      onOver: () => stop("over"),
    });
    let closeTools: (() => void) | undefined;
    let result: Awaited<ReturnType<typeof runPart>>;
    try {
      result = await runPart({
        agentId,
        person,
        prompt: taskPrompt({
          person,
          claimed,
          files,
          ...(research ? { research } : {}),
          ...(problem ? { webProblem: problem } : {}),
          ...(guide === undefined ? {} : { guide }),
          canAskToSearch,
          canRecall: settings.memoryTools.length > 0,
        }),
        tools: [...allowed, ...(deps.guideOf ? [GUIDES_TOOL_NAME] : []), ...settings.memoryTools],
        timeoutMs: timing.agentMs,
        onSession: (sessionKey) => {
          closeTools = openRunTools(sessionKey, run.tools);
        },
      });
    } finally {
      closeTools?.();
    }
    if (await run.ended()) {
      return;
    }
    controller.signal.throwIfAborted();
    const what = writing ? "write the report" : "finish reading the task";
    await fail(
      result.ok
        ? `Couldn't ${what}: the agent stopped before handing anything over.`
        : `Couldn't ${what}: ${FAILED[result.reason] ?? "something went wrong"}.`,
    );
  } catch (error) {
    if (stopped === "over" || (error instanceof StartRefusedError && error.over)) {
      log.info(`todos-shohin: start ${startId} was stopped`);
      return;
    }
    const why =
      stopped === "switched-off"
        ? "Stopped: this was switched off, or WednesdayAI restarted."
        : stopped === "lost"
          ? "Stopped: the connection to Shohin was lost."
          : "Something went wrong.";
    if (!stopped) {
      log.warn(`todos-shohin: start ${startId} part ${part}: ${errorKind(error)}`);
    }
    await fail(why).catch((failure: unknown) => {
      // Shohin fails the start by itself when nobody has been in touch for 2 minutes.
      log.warn(`todos-shohin: start ${startId} could not be failed: ${errorKind(failure)}`);
    });
  } finally {
    endLease();
    params.signal.removeEventListener("abort", switchedOff);
  }
}
