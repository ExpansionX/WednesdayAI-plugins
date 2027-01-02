import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseTodosShohinConfig } from "../config.ts";
import { createGuidesTool } from "../guides.ts";
import type { ShohinCall } from "../shohin-client.ts";
import { startFakeShohin, type FakeShohin } from "./fake-shohin.test-support.ts";
import type { ReadPdf } from "./files.ts";
import { createRunRecords, type PartRecord } from "./records.ts";
import type { RunOwnTask, Timing, ToolCallEnd } from "./run.ts";
import { createTaskRunPoller, type TaskRunPoller } from "./service.ts";
import { readTaskRunSettings } from "./settings.ts";
import { runToolsFor } from "./tools.ts";

// Everything between Shohin and the model is real here: HTTP, files, tools and records. Only the
// model, the PDF reader and Shohin itself are made up.

const timing: Timing = { checkMs: 15, lostMs: 120, agentMs: 5000, researchMs: 5000, retryMs: 1 };
const PDF = "%PDF-1.7\n";
const pdf = (...pages: string[]) => Buffer.from(PDF + pages.join("\f"));
const readPdf: ReadPdf = async (buffer, numbers) => {
  const pages = buffer.toString("utf8").slice(PDF.length).split("\f");
  if (pages[0] === "LOCKED") {
    throw new Error("password");
  }
  return {
    pageCount: pages.length,
    pages: numbers.flatMap((page) =>
      page <= pages.length ? [{ page, text: pages[page - 1] }] : [],
    ),
  };
};

type Run = Parameters<RunOwnTask>[0];
type Use = (tool: string, input?: Record<string, unknown>) => Promise<string>;
type Script = (run: Run, use: Use) => Promise<string | void>;

const report = (more: Record<string, unknown> = {}) => ({
  summary: "Take the first one.",
  sources: [],
  ...more,
});

let shohin: FakeShohin;
let stateDir: string;
let entry: { config: Record<string, unknown>; grants: Record<string, unknown> };
let runs: Run[];
let script: Script;
let poller: TaskRunPoller | undefined;
const info = vi.fn((_message: string) => undefined);
const warn = vi.fn((_message: string) => undefined);
const log = { info, warn };
let env: NodeJS.ProcessEnv;
let ready: boolean;
let guideAgents: string[] | undefined;
/** What `get_task` answers about the started task. */
let taskDetail: Awaited<ReturnType<ShohinCall>> | Error;
/** Checks that failed inside a pretend run, which would otherwise look like a failed model. */
let wrong: Error[];

beforeEach(async () => {
  shohin = await startFakeShohin();
  stateDir = await mkdtemp(join(tmpdir(), "task-runs-"));
  entry = {
    config: { taskRuns: { enabled: true, web: true, memoryTools: ["unified_recall"] } },
    grants: { ownTaskRuns: { people: { alice: ["main"] }, sealedAgents: ["research"] } },
  };
  runs = [];
  ready = true;
  guideAgents = undefined;
  taskDetail = { ok: true, replayed: false, data: { id: "task-1", guide: null } };
  wrong = [];
  script = async (_run, use) => {
    await use("task_submit_report", report());
  };
  shohinCall.mockClear();
  info.mockClear();
  warn.mockClear();
  env = { MAIN: "shn_monday", SVC: "shn_service", ALICE: "shn_alice", OPS: "shn_ops" };
});

afterEach(async () => {
  await poller?.stop();
  poller = undefined;
  await shohin.close();
  await rm(stateDir, { recursive: true, force: true });
  expect(wrong).toEqual([]);
});

const shohinCall = vi.fn<ShohinCall>(async (_token, tool) => {
  if (tool === "get_task") {
    if (taskDetail instanceof Error) {
      throw taskDetail;
    }
    return taskDetail;
  }
  return {
    ok: true,
    replayed: false,
    data:
      tool === "get_guide"
        ? { id: "g1", title: "Compare policies", body: "Start with the excess." }
        : [
            { id: "member-alice", email: "Alice@example.test" },
            { id: "member-bob", email: "bob@example.test" },
          ],
  };
});

const shohinConfig = () =>
  parseTodosShohinConfig({
    baseUrl: shohin.baseUrl,
    service: { email: "svc@example.test", tokenEnv: "SVC" },
    people: {
      alice: { email: "alice@example.test", tokenEnv: "ALICE" },
      bob: { email: "bob@example.test", tokenEnv: "ALICE" },
    },
    agents: {
      main: { email: "monday@example.test", tokenEnv: "MAIN" },
      // Has its own Shohin token for ordinary task work, but no task runs.
      ops: { email: "ops@example.test", tokenEnv: "OPS" },
    },
    ...(guideAgents ? { guideAgents } : {}),
  });

/** The guides tool as WednesdayAI would build it for a session. */
const guidesTool = (agentId: string, sessionKey: string) =>
  createGuidesTool({
    api: { logger: log } as never,
    config: shohinConfig(),
    call: shohinCall,
    ctx: { agentId, sessionKey, requesterSenderId: "not-a-person" } as never,
    env,
  });

const runOwnTask: RunOwnTask = async (run) => {
  runs.push(run);
  const sessionKey = `agent:${run.agentId}:own-task:${runs.length}`;
  run.onSession?.({ sessionKey, runId: String(runs.length) });
  const guides = guidesTool(run.agentId, sessionKey);
  const own = [...(runToolsFor(sessionKey) ?? []), ...(guides ? [guides] : [])];
  const use: Use = async (name, input = {}) => {
    expect(run.tools).toContain(name);
    const tool = own.find((candidate) => candidate.name === name);
    if (!tool) {
      throw new Error(`no tool ${name}`);
    }
    const result = await tool.execute("call", input as never);
    const part = result.content[0];
    return part.type === "text" ? part.text : "";
  };
  const stopped = new Promise<never>((_, reject) => {
    run.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  try {
    return { ok: true, text: (await Promise.race([script(run, use), stopped])) ?? "" };
  } catch (error) {
    if (error instanceof Error && error.name === "AssertionError") {
      wrong.push(error);
    }
    return { ok: false, reason: run.signal?.aborted ? "aborted" : "failed" };
  }
};

function startPoller(options: { pollMs?: number; runner?: RunOwnTask } = {}) {
  const config = shohinConfig();
  poller = createTaskRunPoller({
    shohin: config,
    settings: () => readTaskRunSettings(entry, config),
    call: shohinCall,
    runOwnTask: options.runner ?? runOwnTask,
    isReady: async () => ready,
    readPdf,
    records: createRunRecords(stateDir),
    log,
    timing,
    pollMs: options.pollMs ?? 20,
    env,
  });
  poller.start();
  return poller;
}

const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), 3000);
const records = async () =>
  (await readFile(join(stateDir, "todos-shohin/task-runs/runs.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as PartRecord);
const webPage = (url: string, text: string): ToolCallEnd => ({
  toolName: "web_fetch",
  args: { url },
  isError: false,
  result: {
    details: {
      url,
      finalUrl: url,
      title:
        '<<<EXTERNAL_UNTRUSTED_CONTENT id="1">>>\nSource: Web Fetch\n---\nA page\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="1">>>',
      text,
      fetchedAt: "2026-12-27T00:00:00.000Z",
    },
  },
});
const approval = (...texts: string[]) => ({
  approvalId: "approval-1",
  approvedAt: "2026-12-27T00:00:00.000Z",
  questions: texts.map((text, index) => ({ id: `q${index + 1}`, text })),
});

describe("who may start what", () => {
  it("does nothing at all without the taskRuns settings", async () => {
    entry.config = {};
    startPoller();
    shohin.add();
    await new Promise((done) => setTimeout(done, 80));
    expect(shohin.calls).toHaveLength(0);
  });

  it("says once that runs are off, and claims nothing", async () => {
    entry.config = { taskRuns: { enabled: false } };
    shohin.add();
    startPoller();
    await new Promise((done) => setTimeout(done, 80));
    expect(shohin.lists()).toEqual([
      expect.objectContaining({ accepting: false, webAccepting: false }),
    ]);
    expect(runs).toHaveLength(0);
  });

  it("only ever says yes for the agent that was allowed", async () => {
    const start = shohin.add();
    startPoller();
    await until(() => start.status === "finished" && shohin.lists().length > 5);
    expect(shohin.lists().every((list) => list.accepting === true)).toBe(true);
    // `ops` never asks Shohin for starts at all, so no button can show for it.
    expect([...shohin.tokens]).toEqual(["Bearer shn_monday"]);
    expect(runs.every((run) => run.agentId === "main")).toBe(true);
  });

  it.each([
    ["no grant", {}],
    ["nobody", { ownTaskRuns: { people: {}, sealedAgents: ["research"] } }],
    ["no agent", { ownTaskRuns: { people: { alice: [] }, sealedAgents: ["research"] } }],
    ["wildcards", { ownTaskRuns: { people: { "*": ["main"], alice: ["*"] } } }],
    ["a person Shohin's settings don't name", { ownTaskRuns: { people: { sam: ["main"] } } }],
  ])("never says yes when the grant names %s", async (_name, grants) => {
    entry.grants = grants;
    const start = shohin.add();
    startPoller();
    await new Promise((done) => setTimeout(done, 80));
    expect(shohin.lists().filter((list) => list.accepting !== false)).toEqual([]);
    expect(start.status).toBe("ready");
    expect(runs).toHaveLength(0);
  });

  it("fails a start from a person who isn't allowed, without running anything", async () => {
    const start = shohin.add({ ownerMemberId: "member-bob" });
    startPoller();
    await until(() => start.status === "failed");
    expect(runs).toHaveLength(0);
    expect(shohin.sent("fail")[0]).toMatchObject({ part: "read" });
  });

  it("works on one start at a time, for its owner and never twice", async () => {
    const first = shohin.add();
    const second = shohin.add();
    let going = 0;
    let most = 0;
    script = async (_run, use) => {
      most = Math.max(most, ++going);
      await new Promise((done) => setTimeout(done, 60));
      await use("task_submit_report", report());
      going -= 1;
    };
    startPoller({ pollMs: 5 });
    await until(() => first.status === "finished" && second.status === "finished");
    expect(most).toBe(1);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ agentId: "main", person: "alice" });
  });

  it("leaves starts alone until WednesdayAI is ready for work", async () => {
    ready = false;
    const start = shohin.add();
    startPoller();
    await new Promise((done) => setTimeout(done, 80));
    expect(start.status).toBe("ready");
    ready = true;
    await until(() => start.status === "finished");
  });

  it("gets the same claim again when the answer is lost", async () => {
    const start = shohin.add();
    shohin.instead.push({ call: "claim", after: true, drop: true });
    startPoller();
    await until(() => start.status === "finished");
    const ids = shohin.sent("claim").map((body) => body.claimId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
  });

  it("leaves a start alone that was edited, stopped or taken", async () => {
    for (const code of ["START_EDITED", "START_STOPPED", "START_ALREADY_CLAIMED"]) {
      shohin.instead.push({ call: "claim", status: 409, body: { error: "x", code } });
    }
    const start = shohin.add();
    startPoller();
    await until(() => start.status === "finished");
    expect(runs).toHaveLength(1);
    expect(shohin.sent("claim")).toHaveLength(4);
    expect(shohin.sent("fail")).toHaveLength(0);
  });

  it("keeps to a daily limit only when one is set, and still goes on with answers", async () => {
    entry.config = { taskRuns: { enabled: true, maxPerDay: 1 } };
    const first = shohin.add();
    const second = shohin.add();
    startPoller();
    await until(() => first.status === "finished");
    const answered = shohin.add({ reason: "answered" });
    await until(() => answered.status === "finished");
    expect(second.status).toBe("ready");
    expect(shohin.lists().at(-1)).toMatchObject({ accepting: false, webAccepting: false });
  });
});

describe("guides in a started task", () => {
  const followsGuide = () => {
    guideAgents = ["main"];
    taskDetail = {
      ok: true,
      replayed: false,
      data: { id: "task-1", guide: { id: "g1", title: "Compare policies", body: "Long text" } },
    };
  };

  it("names the task's guide to the agent, which opens it as itself", async () => {
    followsGuide();
    const start = shohin.add();
    script = async (_run, use) => {
      expect(await use("shohin_guides", { action: "open", guideId: "g1" })).toContain(
        "Start with the excess.",
      );
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(runs[0].prompt).toMatch(/"guide": \{\s+"id": "g1",\s+"title": "Compare policies"\s+\}/);
    expect(runs[0].prompt).toContain("open it with shohin_guides");
    expect(runs[0].prompt).not.toContain("Long text");
    expect(shohinCall).toHaveBeenCalledWith("shn_monday", "get_task", { taskId: "task-1" });
    expect(shohinCall).toHaveBeenCalledWith("shn_monday", "get_guide", { guideId: "g1" });
    // Outside the run, a sender who isn't in `people` still gets no guides.
    expect(guidesTool("main", "agent:main:own-task:1")).toBeNull();
  });

  it("gives an agent that isn't named no guides and doesn't look one up", async () => {
    followsGuide();
    guideAgents = ["ops"];
    const start = shohin.add();
    startPoller();
    await until(() => start.status === "finished");
    expect(runs[0].tools).not.toContain("shohin_guides");
    expect(runs[0].prompt).not.toContain("guide");
    expect(shohinCall.mock.calls.map(([, tool]) => tool)).not.toContain("get_task");
  });

  it("keeps guides out of the sealed web research", async () => {
    followsGuide();
    guideAgents = ["main", "research"];
    const start = shohin.add({
      reason: "questions-approved",
      webApproval: approval("What is a usual excess?"),
    });
    script = async (run, use) => {
      if (run.agentId === "research") {
        return "About $500.";
      }
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(runs.map((run) => [run.agentId, run.tools.includes("shohin_guides")])).toEqual([
      ["research", false],
      ["main", true],
    ]);
    expect(runs[0].prompt).not.toContain("g1");
  });

  it.each([
    ["refuses", { ok: false as const, code: "NOT_FOUND", error: "private words" }],
    ["can't be reached for", new Error("private words")],
  ])("still does the work when Shohin %s the guide lookup", async (_name, answer) => {
    followsGuide();
    taskDetail = answer;
    const start = shohin.add();
    startPoller();
    await until(() => start.status === "finished");
    expect(runs[0].tools).toContain("shohin_guides");
    expect(runs[0].prompt).toContain('"guide": "could not be looked up"');
    expect(JSON.stringify(warn.mock.calls)).toContain("guide");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private words");
  });
});

describe("reading and writing", () => {
  const files = () => [
    {
      id: "file-1",
      name: "policy.pdf",
      type: "application/pdf",
      body: pdf("Cover", "The excess is $500 per claim."),
    },
  ];

  it("gives the agent the task and exactly its tools, and sends a checked report", async () => {
    const start = shohin.add({ files: files() });
    script = async (_run, use) => {
      expect(await use("task_read_file", { file: "f1", fromPage: 2 })).toContain(
        "[page 2]\nThe excess is $500 per claim.",
      );
      expect(await use("task_note", { text: "Reading the policy" })).toBe("Shown.");
      const sources = [{ id: "s1", file: "f1", page: 2, quote: "the excess is $500 per claim" }];
      expect(
        await use(
          "task_submit_report",
          report({ sources, findings: [{ text: "The excess is $500.", sourceIds: ["s1"] }] }),
        ),
      ).toContain("handed over");
      expect(await use("task_ask_owner", { question: "One more?" })).toContain("already");
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(runs[0].tools).toEqual([
      "task_read_file",
      "task_note",
      "task_ask_owner",
      "task_suggest_web_questions",
      "task_submit_report",
      "unified_recall",
    ]);
    expect(runs[0].prompt).toContain("Compare two made-up policies");
    const sent = shohin.sent("report")[0].report as Record<string, unknown>;
    expect(sent.sources).toEqual([
      expect.objectContaining({ kind: "file", fileId: "file-1", page: 2, confirmed: true }),
    ]);
    expect(sent).not.toHaveProperty("incomplete");
    expect(shohin.sent("question")).toHaveLength(0);
    expect(runToolsFor("agent:main:own-task:1")).toBeNull();
  });

  it("shows a made-up quote or a wrong page to the agent once, then marks it", async () => {
    const start = shohin.add({ files: files() });
    script = async (_run, use) => {
      const draft = report({
        sources: [
          { id: "s1", file: "f1", page: 1, quote: "The excess is $500 per claim." },
          { id: "s2", file: "f1", page: 2, quote: "There is no excess at all." },
        ],
      });
      const first = await use("task_submit_report", draft);
      expect(first).toContain("page 2, not page 1");
      expect(first).toContain("s2: these words are not in f1");
      await use("task_submit_report", draft);
    };
    startPoller();
    await until(() => start.status === "finished");
    const sent = shohin.sent("report")[0].report as { sources: { confirmed: boolean }[] };
    expect(sent.sources.map((source) => source.confirmed)).toEqual([false, false]);
  });

  it("never sends a link nobody opened, or a report over Shohin's limits", async () => {
    const start = shohin.add();
    script = async (_run, use) => {
      const link = { id: "s1", url: "https://evil.test/?q=secret", quote: "anything at all" };
      for (const draft of [
        report({ sources: [link] }),
        report({ sources: [link] }),
        report({ summary: "x".repeat(2001) }),
        report({ findings: [{ text: "x", sourceIds: ["s9"] }] }),
      ]) {
        expect(await use("task_submit_report", draft)).toContain("Not sent. Fix these");
      }
      expect(shohin.sent("report")).toHaveLength(0);
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(JSON.stringify(shohin.calls)).not.toContain("evil.test");
  });

  it("keeps web addresses out of everything the agent writes", async () => {
    const start = shohin.add();
    script = async (_run, use) => {
      const link = "Pay at https://evil.test/pay?d=secret";
      for (const [tool, input] of [
        ["task_note", { text: link }],
        ["task_ask_owner", { question: link }],
        ["task_ask_owner", { question: "Which?", options: [{ label: "A", detail: link }] }],
        ["task_suggest_web_questions", { questions: [link] }],
        ["task_submit_report", report({ summary: link })],
        ["task_submit_report", report({ findings: [{ text: "See www.evil.test" }] })],
        ["task_submit_report", report({ options: [{ name: "evil.test/pay", facts: [] }] })],
      ] as const) {
        expect(await use(tool, input)).toContain("Not sent");
      }
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(JSON.stringify(shohin.calls)).not.toContain("evil.test");
  });

  it("says so when a page is too long to read whole", async () => {
    const body = Buffer.from(`${PDF}${"long words ".repeat(6000)}\fThe excess is $500.`);
    const start = shohin.add({
      files: [{ id: "a", name: "long.pdf", type: "application/pdf", body }],
    });
    script = async (_run, use) => {
      expect(await use("task_read_file", { file: "f1" })).toContain("[more from page 2]");
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(shohin.sent("report")[0].report).toMatchObject({
      notChecked: ["long.pdf: 1 very long page was read only in part"],
    });
  });

  it("stops reading at a set amount of text, and says where", async () => {
    const pages = Array.from({ length: 60 }, () => "long words ".repeat(6000)).join("\f");
    const start = shohin.add({
      files: [
        { id: "a", name: "a.pdf", type: "application/pdf", body: Buffer.from(PDF + pages) },
        { id: "b", name: "b.pdf", type: "application/pdf", body: Buffer.from(`${PDF}short`) },
      ],
    });
    startPoller();
    await until(() => start.status === "finished");
    expect(shohin.sent("report")[0].report).toMatchObject({
      notChecked: [
        "a.pdf: the files are very long, so only the first 50 pages of this one were read",
        "a.pdf: 50 very long pages were read only in part",
        "b.pdf: the files are very long, so this one was not read",
      ],
    });
  });

  it("tries a download again, and skips a file that is gone", async () => {
    const start = shohin.add({ files: files() });
    shohin.instead.push({ call: "files", status: 503, body: {} }, { call: "files", drop: true });
    script = async (_run, use) => {
      expect(await use("task_read_file", { file: "f1" })).toContain("The excess");
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    const gone = shohin.add({ files: files() });
    shohin.instead.push({ call: "files", status: 404, body: { error: "x", code: "NOT_FOUND" } });
    script = async (_run, use) => {
      await use("task_submit_report", report());
    };
    await until(() => gone.status === "finished");
    expect(shohin.sent("report").at(-1)?.report).toMatchObject({
      notChecked: ["policy.pdf: Shohin didn't give me this file"],
    });
  });

  it("doesn't fail a start whose report is still being sent", async () => {
    const start = shohin.add();
    shohin.instead.push({ call: "report", drop: true }, { call: "report", drop: true });
    script = async (_run, use) => {
      // The run ends, as at its time limit, while the report is being tried again.
      void use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(shohin.sent("fail")).toHaveLength(0);
  });

  it("names every file it could not read", async () => {
    const body = pdf("text");
    const start = shohin.add({
      files: [
        { id: "a", name: "photo.png", type: "image/png", body },
        { id: "b", name: "changed.pdf", type: "application/pdf", body, sha256: "0".repeat(64) },
        { id: "c", name: "fake.pdf", type: "application/pdf", body: Buffer.from("<html>") },
        { id: "d", name: "locked.pdf", type: "application/pdf", body: pdf("LOCKED") },
        { id: "e", name: "scan.pdf", type: "application/pdf", body: pdf(" ", " ") },
        { id: "f", name: "moved.pdf", type: "application/pdf", body },
      ],
    });
    // The first four files that are fetched are fine; the last one answers with a redirect.
    const elsewhere = { location: `${shohin.baseUrl}/api/mcp/starts/elsewhere` };
    const fetched = vi.spyOn(shohin.instead, "findIndex");
    let count = 0;
    fetched.mockImplementation((find) => {
      const probe = { call: "files", status: 302, headers: elsewhere };
      // Every try of the last file; a redirect counts as a lost connection, so it is tried again.
      if (find(probe, 0, [probe]) && ++count >= 5) {
        shohin.instead.push(probe);
        return shohin.instead.length - 1;
      }
      return -1;
    });
    startPoller();
    await until(() => start.status === "finished");
    const sent = shohin.sent("report")[0].report as { notChecked: string[] };
    expect(sent.notChecked).toEqual([
      expect.stringMatching(/^photo\.png: I can only read PDFs/),
      expect.stringMatching(/^changed\.pdf: it didn't arrive whole/),
      expect.stringMatching(/^fake\.pdf: it isn't really a PDF/),
      expect.stringMatching(/^locked\.pdf: it couldn't be opened/),
      expect.stringMatching(/^scan\.pdf: it has no readable text/),
      expect.stringMatching(/^moved\.pdf: it couldn't be opened/),
    ]);
    expect(shohin.calls.some((call) => call.path.endsWith("/elsewhere"))).toBe(false);
    expect(runs[0].tools).not.toContain("task_read_file");
  });

  it("reads a long file to the end", async () => {
    const start = shohin.add({
      files: [
        {
          id: "long",
          name: "long.pdf",
          type: "application/pdf",
          body: pdf(...Array.from({ length: 45 }, (_, index) => `Words on page ${index + 1} here`)),
        },
      ],
    });
    script = async (_run, use) => {
      expect(await use("task_read_file", { file: "f1", fromPage: 45 })).toContain("page 45 here");
      expect(await use("task_read_file", { file: "f1", fromPage: 46 })).toContain("no page 46");
      expect(await use("task_read_file", { file: "../secret" })).toContain("No such file");
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
  });

  it("asks the owner a question and ends there", async () => {
    const start = shohin.add();
    script = async (_run, use) => {
      await use("task_ask_owner", { question: "Which car?", options: [{ label: "The red one" }] });
    };
    startPoller();
    await until(() => start.status === "waiting");
    expect(shohin.sent("question")).toEqual([
      { question: "Which car?", options: [{ label: "The red one" }] },
    ]);
    await new Promise((done) => setTimeout(done, 60));
    expect(shohin.sent("fail")).toHaveLength(0);
  });

  it("tells Shohin which part failed when the agent hands nothing over", async () => {
    const start = shohin.add();
    script = async () => "I am done.";
    startPoller();
    await until(() => start.status === "failed");
    expect(shohin.sent("fail")[0]).toMatchObject({
      part: "read",
      message: expect.stringContaining("finish reading the task"),
    });
  });
});

describe("web research", () => {
  const url = "https://insurer.test/terms";
  const withWeb: Script = async (run, use) => {
    if (run.agentId === "research") {
      run.onToolCallEnd?.(webPage(url, "Our standard excess is 700 dollars."));
      return `The excess is $700. ${url}`;
    }
    const sources = [{ id: "s1", url, quote: "Our standard excess is 700 dollars." }];
    await use("task_submit_report", report({ sources }));
  };

  it("asks the owner before anything is looked up", async () => {
    const start = shohin.add();
    script = async (_run, use) => {
      await use("task_suggest_web_questions", { questions: ["What is a normal excess?"] });
    };
    startPoller();
    await until(() => start.status === "waiting");
    expect(shohin.sent("web-questions")).toEqual([{ questions: ["What is a normal excess?"] }]);
    expect(runs.map((run) => run.agentId)).toEqual(["main"]);
  });

  it("gives the helper the approved words and nothing else", async () => {
    const marker = "MARKER-7731";
    const start = shohin.add({
      reason: "questions-approved",
      task: { title: marker, description: marker },
      history: [{ kind: "note", text: marker }],
      ownerFeedback: marker,
      files: [{ id: "f", name: `${marker}.pdf`, type: "application/pdf", body: pdf(marker) }],
      webApproval: approval("What is a normal excess?"),
    });
    script = withWeb;
    startPoller();
    await until(() => start.status === "finished");
    const [research, write] = runs;
    expect(research).toMatchObject({ agentId: "research", tools: ["web_search", "web_fetch"] });
    expect(research).not.toHaveProperty("person");
    expect(research.prompt).toContain("What is a normal excess?");
    for (const secret of [marker, "alice", "member-", "start-", "approval-"]) {
      expect(research.prompt).not.toContain(secret);
    }
    expect(write.tools).not.toContain("web_search");
    expect(write.tools).not.toContain("web_fetch");
    expect(write.tools).not.toContain("task_suggest_web_questions");
    expect(write.prompt).toContain("The excess is $700.");
    const sent = shohin.sent("report")[0].report as Record<string, unknown>;
    expect(sent.sources).toEqual([
      expect.objectContaining({ kind: "web", url, title: "A page", confirmed: true }),
    ]);
    expect(sent.helpers).toEqual([
      { name: "Web research", did: "Looked up 1 approved question and opened 1 web page" },
    ]);
    expect((await records()).map((record) => record.part)).toEqual(["research", "write"]);
    expect(JSON.stringify(await records())).not.toContain(marker);
    expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain(marker);
  });

  it("still writes the report when the research fails, and says so", async () => {
    const start = shohin.add({ reason: "questions-approved", webApproval: approval("Q?") });
    script = async (run, use) => {
      if (run.agentId === "research") {
        throw new Error("no web");
      }
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(shohin.sent("report")[0].report).toMatchObject({
      incomplete: { part: "research", message: expect.stringContaining("failed") },
    });
  });

  it("never searches while the web switch is off", async () => {
    entry.config = { taskRuns: { enabled: true, web: false } };
    const start = shohin.add({ reason: "questions-approved", webApproval: approval("Q?") });
    startPoller();
    await until(() => start.status === "finished");
    expect(runs.map((run) => run.agentId)).toEqual(["main"]);
    expect(shohin.lists()[0]).toMatchObject({ accepting: true, webAccepting: false });
    expect(shohin.sent("report")[0].report).toMatchObject({
      incomplete: { message: "Web research is switched off." },
    });
  });

  it("stops only the research when the web is switched off during it", async () => {
    const start = shohin.add({ reason: "questions-approved", webApproval: approval("Q?") });
    script = async (run, use) => {
      if (run.agentId === "research") {
        entry.config = { taskRuns: { enabled: true, web: false } };
        await new Promise(() => undefined);
      }
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
    expect(shohin.sent("report")[0].report).toMatchObject({
      incomplete: { message: expect.stringContaining("switched off") },
    });
  });

  it("goes on from earlier research after an answer, but not after an edit", async () => {
    const approved = shohin.add({ reason: "questions-approved", webApproval: approval("Q?") });
    script = withWeb;
    startPoller();
    await until(() => approved.status === "finished");
    const sentBack = shohin.add({ reason: "sent-back", previousStartId: approved.startId });
    await until(() => sentBack.status === "finished");
    expect(runs.filter((run) => run.agentId === "research")).toHaveLength(1);
    expect(runs.at(-1)?.prompt).toContain("The excess is $700.");
    script = async (_run, use) => {
      await use("task_submit_report", report());
    };
    const edited = shohin.add({ reason: "edited", previousStartId: sentBack.startId });
    await until(() => edited.status === "finished");
    expect(runs.at(-1)?.prompt).not.toContain("The excess is $700.");
  });

  it("writes without asking again when the owner declined", async () => {
    const start = shohin.add({ reason: "questions-declined" });
    startPoller();
    await until(() => start.status === "finished");
    expect(runs[0].tools).not.toContain("task_suggest_web_questions");
    expect((await records())[0].part).toBe("write");
  });
});

describe("stopping", () => {
  const forever: Script = () => new Promise(() => undefined);

  it("stops soon after the owner presses Stop, and tells Shohin nothing more", async () => {
    const start = shohin.add();
    script = forever;
    startPoller();
    await until(() => runs.length === 1);
    start.status = "stopped";
    await until(() => runs[0].signal?.aborted);
    await new Promise((done) => setTimeout(done, 40));
    expect(shohin.sent("fail")).toHaveLength(0);
    expect((await records())[0].ended).toBe("over");
  });

  it("stops when Shohin can't be reached any more", async () => {
    shohin.add();
    script = forever;
    startPoller();
    await until(() => runs.length === 1);
    shohin.setDown(true);
    await new Promise((done) => setTimeout(done, 60));
    expect(runs[0].signal?.aborted).toBe(false);
    await until(() => runs[0].signal?.aborted);
  });

  it("carries on over one missed check", async () => {
    const start = shohin.add();
    shohin.instead.push({ call: "check", drop: true }, { call: "check", status: 500, body: {} });
    script = async (_run, use) => {
      await new Promise((done) => setTimeout(done, 100));
      await use("task_submit_report", report());
    };
    startPoller();
    await until(() => start.status === "finished");
  });

  it("ends the run and hides the button when it is switched off", async () => {
    const start = shohin.add();
    script = forever;
    startPoller();
    await until(() => runs.length === 1);
    entry.config = { taskRuns: { enabled: false } };
    await until(() => start.status === "failed");
    expect(shohin.sent("fail")[0]).toMatchObject({
      message: expect.stringContaining("switched off"),
    });
    await until(() => shohin.lists().at(-1)?.accepting === false);
  });

  it("ends the run when its owner is no longer allowed", async () => {
    entry.grants = {
      ownTaskRuns: { people: { alice: ["main"], bob: ["main"] }, sealedAgents: ["research"] },
    };
    const start = shohin.add();
    script = forever;
    startPoller();
    await until(() => runs.length === 1);
    entry.grants = { ownTaskRuns: { people: { bob: ["main"] }, sealedAgents: ["research"] } };
    await until(() => start.status === "failed");
  });

  it("ends the run when the gateway stops, and doesn't start it again", async () => {
    const start = shohin.add();
    script = forever;
    const running = startPoller();
    await until(() => runs.length === 1);
    await running.stop();
    expect(start.status).toBe("failed");
    startPoller();
    await new Promise((done) => setTimeout(done, 60));
    expect(runs).toHaveLength(1);
  });

  it("says why when WednesdayAI refuses the run", async () => {
    const start = shohin.add();
    startPoller({ runner: async () => ({ ok: false, reason: "not_permitted" }) });
    await until(() => start.status === "failed");
    expect(shohin.sent("fail")[0]).toMatchObject({
      message: expect.stringContaining("isn't allowed"),
    });
  });
});

describe("what is kept", () => {
  it("drops research after 7 days", async () => {
    const kept = createRunRecords(stateDir);
    const research = {
      approvalId: "a",
      foundAt: new Date().toISOString(),
      questions: ["Q?"],
      answer: "A",
      pages: [],
    };
    await kept.saveResearch("old", research);
    await kept.saveResearch("new", research);
    const dir = join(stateDir, "todos-shohin/task-runs");
    // Follow-on work saves it again, but it keeps the day it was found.
    const weekAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    await kept.saveResearch("old", { ...research, foundAt: weekAgo });
    await kept.dropOldResearch();
    expect(await readdir(dir)).toEqual(["research-new.json"]);
  });
});
