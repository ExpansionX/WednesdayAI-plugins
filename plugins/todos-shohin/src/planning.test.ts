import { describe, expect, it, vi } from "vitest";
import plugin from "../index.ts";
import { parseTodosShohinConfig } from "./config.ts";
import { createPlanningTool } from "./planning.ts";

const raw = {
  baseUrl: "https://shohin.test",
  service: { email: "svc@example.test", tokenEnv: "SVC" },
  people: { alice: { email: "alice@example.test", tokenEnv: "ALICE" } },
  agents: {
    main: { email: "monday@ai.shohin.invalid", tokenEnv: "MAIN" },
    kids: { email: "kids@ai.shohin.invalid", tokenEnv: "KIDS" },
  },
  planningAgents: ["main", "ghost"],
};

const WORK = { id: "p1", name: "Operations", kind: "internal", epics: [] };
const EPIC = { id: "e1", title: "29 Dec", description: "Sum", project: WORK, tasks: [] };
const DECISION = {
  id: "d1",
  question: "Restart?",
  status: "open",
  projectId: "p1",
  parent: { kind: "epic", id: "e1", title: "29 Dec" },
  owner: null,
  latestAnswer: null,
  options: [{ id: "o1", label: "Yes", notes: null }],
  answers: [] as object[],
};
const MEMBERS = [
  { id: null, label: "Unassigned", email: null },
  { id: "m-alice", label: "Alice", email: "Alice@example.test" },
  { id: "m-monday", label: "Monday (AI)", email: "monday@ai.shohin.invalid" },
];

function setup(answers: Record<string, unknown> = {}, ctx: object = {}, settings: object = raw) {
  const calls: Array<[string, string, Record<string, unknown>]> = [];
  const data: Record<string, unknown> = {
    get_project: WORK,
    get_epic: EPIC,
    get_decision: DECISION,
    list_decisions: [],
    list_comments: [],
    list_assignees: MEMBERS,
    ...answers,
  };
  const warn = vi.fn();
  const tool = createPlanningTool({
    api: { logger: { warn } } as never,
    config: parseTodosShohinConfig(settings),
    call: async (token, name, args) => {
      calls.push([token, name, args]);
      const found = name in data ? data[name] : { id: "new" };
      if (found instanceof Error) {
        throw found;
      }
      const refused = found as { code?: string };
      return refused?.code
        ? { ok: false, error: "Not allowed", ...(refused as { code: string }) }
        : { ok: true, data: found, replayed: false };
    },
    ctx: { agentId: "main", canonicalIdentity: "alice", ...ctx } as never,
    env: { MAIN: "shn_main", SVC: "shn_svc", ALICE: "shn_alice" },
  });
  const run = async (input: object) =>
    (await tool!.execute("c1", input as never)).details as Record<string, unknown>;
  const writes = () => calls.filter(([, name]) => !/^(get|list)_/.test(name));
  return { tool, run, calls, writes, warn };
}

const PERSONAL = { ...WORK, kind: "personal" };

describe("shohin_planning", () => {
  it("is only there for a named agent with its own member", () => {
    expect(setup().tool?.name).toBe("shohin_planning");
    for (const agentId of ["kids", "ghost", "constructor", undefined]) {
      expect(setup({}, { agentId }).tool).toBeNull();
    }
  });

  it("is there for a configured person or a run nobody sent, never a group or a stranger", () => {
    const direct = { runtimeIdentity: { agentId: "main", peerKind: "direct" } };
    expect(setup({}, direct).tool).not.toBeNull();
    expect(setup({}, { canonicalIdentity: undefined }).tool).not.toBeNull();
    for (const ctx of [
      { runtimeIdentity: { agentId: "main", canonicalIdentity: "alice", peerKind: "group" } },
      { runtimeIdentity: { agentId: "main", peerKind: "channel" } },
      { canonicalIdentity: "mallory" },
      { canonicalIdentity: undefined, requesterSenderId: "+000" },
    ]) {
      expect(setup({}, ctx).tool).toBeNull();
    }
  });

  it("is registered, and says when a named agent has no member", () => {
    const registerTool = vi.fn();
    const warn = vi.fn();
    plugin.register({
      pluginConfig: raw,
      logger: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      registerTodoProvider: vi.fn(),
      registerCli: vi.fn(),
      registerService: vi.fn(),
      registerTool,
      on: vi.fn(),
    } as never);
    const entry = registerTool.mock.calls.find(
      ([, options]) => options?.name === "shohin_planning",
    );
    expect(entry?.[0]({ agentId: "main" }).name).toBe("shohin_planning");
    expect(entry?.[0]({ agentId: "kids" })).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"ghost"'));
  });

  it("acts only with the agent's own token", async () => {
    const { run, calls } = setup();
    await run({ action: "projects" }).catch(() => {});
    await run({ action: "ask", epicId: "e1", title: "Restart?" });
    await run({ action: "comment", epicId: "e1", text: "Hi" });
    expect(new Set(calls.map(([token]) => token))).toEqual(new Set(["shn_main"]));
  });

  it.each([
    [{ action: "project", projectId: "p1" }],
    [{ action: "create_epic", projectId: "p1", title: "x" }],
    [{ action: "epic", epicId: "e1" }],
    [{ action: "update_epic", epicId: "e1", text: "x" }],
    [{ action: "decisions", epicId: "e1" }],
    [{ action: "ask", epicId: "e1", title: "x" }],
    [{ action: "add_action", epicId: "e1", title: "x" }],
    [{ action: "comments", epicId: "e1" }],
    [{ action: "decision", decisionId: "d1" }],
    [{ action: "edit_question", decisionId: "d1", title: "x" }],
    [{ action: "comments", decisionId: "d1" }],
    [{ action: "comment", decisionId: "d1", text: "x" }],
  ])("refuses a personal project: %j", async (input) => {
    const { run, writes } = setup({
      get_project: PERSONAL,
      get_epic: { ...EPIC, project: PERSONAL },
    });
    const answer = await run(input);
    expect(answer).toEqual({ ok: false, detail: expect.stringContaining("personal") });
    expect(writes()).toEqual([]);
  });

  describe("in a direct chat with someone who let the agent in", () => {
    const agents = (on: boolean) => ({ agents: [{ email: "monday@ai.shohin.invalid", on }] });
    const letIn = { list_my_agents: agents(true) };
    const direct = { runtimeIdentity: { agentId: "main", peerKind: "direct" } };
    const personal = { ...letIn, get_epic: { ...EPIC, project: PERSONAL }, get_project: PERSONAL };

    it("uses the person's token for their personal project, and signs as the agent", async () => {
      const { run, writes } = setup(personal, direct);
      await run({ action: "update_epic", epicId: "e1", text: "x" });
      await run({ action: "comment", epicId: "e1", text: "Hi" });
      expect(writes()).toEqual([
        ["shn_alice", "update_epic", { epicId: "e1", description: "x" }],
        ["shn_alice", "add_comment", { epicId: "e1", body: "Hi", authorAgentId: "main" }],
      ]);
    });

    it("lists their personal projects, and stays itself in work projects", async () => {
      const { run, calls, writes } = setup({ ...letIn, list_projects: [WORK] }, direct);
      await run({ action: "projects" });
      expect(calls).toEqual([
        ["shn_main", "list_projects", { scope: "organization" }],
        ["shn_alice", "list_my_agents", {}],
        ["shn_alice", "list_projects", { scope: "personal" }],
      ]);
      await run({ action: "comment", epicId: "e1", text: "Hi" });
      expect(writes()).toEqual([["shn_main", "add_comment", { epicId: "e1", body: "Hi" }]]);
    });

    it("never uses the person's token in a work project the agent can't open", async () => {
      const { run, writes } = setup({ ...letIn, get_epic: { code: "NOT_FOUND" } }, direct);
      expect(await run({ action: "update_epic", epicId: "e1", text: "x" })).toMatchObject({
        ok: false,
      });
      expect(writes()).toEqual([]);
    });

    it.each([agents(false), { code: "ERROR" }, new Error("boom")])(
      "stays out unless they switched the agent on: %j",
      async (list_my_agents) => {
        const { run, calls } = setup(
          { ...personal, list_my_agents, list_projects: [WORK] },
          direct,
        );
        expect(await run({ action: "epic", epicId: "e1" })).toEqual({
          ok: false,
          detail: expect.stringContaining("personal"),
        });
        expect(await run({ action: "projects" })).toMatchObject({ projects: [{ id: "p1" }] });
        const asAlice = calls.filter(([token]) => token === "shn_alice").map(([, name]) => name);
        expect(new Set(asAlice)).toEqual(new Set(["list_my_agents"]));
      },
    );

    it.each([{ canonicalIdentity: undefined }, { runtimeIdentity: { agentId: "main" } }])(
      "stays out in a scheduled run or an unknown kind of chat: %j",
      async (ctx) => {
        const { run, calls } = setup(personal, ctx);
        expect(await run({ action: "epic", epicId: "e1" })).toMatchObject({ ok: false });
        expect(calls.map(([token]) => token)).toEqual(["shn_main"]);
      },
    );
  });

  it("refuses a decision on a task that was handed over, whose project it can't open", async () => {
    const { run } = setup({ get_project: { code: "NOT_FOUND" } });
    expect(await run({ action: "decision", decisionId: "d1" })).toEqual({
      ok: false,
      detail: "Not allowed",
    });
  });

  it("asks a question of the person it is helping, once", async () => {
    const input = {
      action: "ask",
      epicId: "e1",
      title: "Restart?",
      text: "I recommend yes.",
      options: [{ label: " Yes ", notes: "Go" }, { label: "No" }],
      dueDate: "2027-01-03",
    };
    const first = setup();
    expect(await first.run(input)).toEqual({ ok: true, id: "new" });
    expect(first.writes()).toEqual([
      [
        "shn_main",
        "create_decision",
        {
          epicId: "e1",
          question: "Restart?",
          context: "I recommend yes.",
          options: [{ label: "Yes", notes: "Go" }, { label: "No" }],
          ownerId: "m-alice",
          dueDate: "2027-01-03",
        },
      ],
    ]);
    const again = setup({ list_decisions: [DECISION] });
    expect(await again.run(input)).toEqual({ ok: true, id: "d1", alreadyThere: true });
    expect(again.writes()).toEqual([]);
  });

  it("edits an open question and keeps the options it still has", async () => {
    const { run, writes } = setup();
    await run({
      action: "edit_question",
      decisionId: "d1",
      options: [{ label: "Yes" }, { label: "Later" }],
    });
    expect(writes()[0]?.[2]).toEqual({
      decisionId: "d1",
      options: [{ id: "o1", label: "Yes" }, { label: "Later" }],
    });
  });

  it.each([{ answers: [{}] }, { status: "cancelled" }, { status: "decided" }])(
    "never changes an answered or closed question: %j",
    async (state) => {
      const { run, writes } = setup({ get_decision: { ...DECISION, ...state } });
      expect(await run({ action: "edit_question", decisionId: "d1", title: "x" })).toMatchObject({
        ok: false,
      });
      expect(writes()).toEqual([]);
    },
  );

  it("says who recorded an answer, not only who is said to have decided", async () => {
    const { run } = setup({
      list_decisions: [
        {
          ...DECISION,
          latestAnswer: {
            optionLabel: "Yes",
            answer: null,
            decidedBy: "Alice",
            decidedAt: "2027-01-01",
            recordedBy: { id: "m-x", name: "Riley", email: "riley@ai.shohin.invalid" },
          },
        },
      ],
    });
    expect(await run({ action: "decisions", epicId: "e1" })).toMatchObject({
      decisions: [{ latestAnswer: { decidedBy: "Alice", recordedBy: "Riley" } }],
    });
  });

  it("adds an action item to the epic for the person it is helping", async () => {
    const { run, writes } = setup();
    const input = {
      action: "add_action",
      epicId: "e1",
      title: "Trace the gap",
      assignee: "main",
      links: [{ url: "https://example.test/a", label: "Ticket" }],
    };
    expect(await run(input)).toEqual({ ok: true, id: "new" });
    await run(input);
    const [first, second] = writes();
    expect(first?.[2]).toMatchObject({
      projectId: "p1",
      epicId: "e1",
      assigneeId: "m-monday",
      requestedById: "m-alice",
      links: [{ kind: "url", ref: "https://example.test/a", url: "https://example.test/a" }],
    });
    expect(first?.[2].idempotencyKey).toBe(second?.[2].idempotencyKey);
  });

  it("answers a repeated action item with the first one", async () => {
    const { run } = setup({
      create_task: { code: "IDEMPOTENCY_CONFLICT", details: { resourceId: "t-first" } },
    });
    expect(await run({ action: "add_action", epicId: "e1", title: "x" })).toEqual({
      ok: true,
      id: "t-first",
    });
  });

  it("refuses someone who isn't a member, and lists who is", async () => {
    const { run, writes } = setup();
    for (const assignee of ["nobody", "constructor", "kids"]) {
      expect(await run({ action: "add_action", epicId: "e1", title: "x", assignee })).toMatchObject(
        { ok: false, detail: expect.stringContaining(assignee) },
      );
    }
    expect(writes()).toEqual([]);
    expect(await run({ action: "members" })).toEqual({
      ok: true,
      members: [
        { use: "alice", name: "Alice" },
        { use: "main", name: "Monday (AI)" },
      ],
    });
  });

  it("goes by member id for an agent that shares a person's key", async () => {
    const agents = { ...raw.agents, alice: { email: "bot@ai.shohin.invalid", tokenEnv: "BOT" } };
    const bot = { id: "m-bot", label: "Alice (AI)", email: "bot@ai.shohin.invalid" };
    const { run, writes } = setup({ list_assignees: [...MEMBERS, bot] }, {}, { ...raw, agents });
    expect(await run({ action: "members" })).toMatchObject({
      members: [{ use: "alice" }, { use: "main" }, { use: "m-bot" }],
    });
    await run({ action: "add_action", epicId: "e1", title: "x", assignee: "m-bot" });
    expect(writes()[0]?.[2]).toMatchObject({ assigneeId: "m-bot" });
  });

  it("doesn't say the same thing twice in a row", async () => {
    const { run, writes } = setup({
      list_comments: [{ body: "Hi", author: { id: "m", email: "monday@ai.shohin.invalid" } }],
    });
    expect(await run({ action: "comment", epicId: "e1", text: "Hi" })).toMatchObject({
      alreadyThere: true,
    });
    expect(writes()).toEqual([]);
  });

  it("has no way to answer, close, move or delete", async () => {
    const { run, writes } = setup();
    for (const action of ["decide", "delete_decision", "move_epic", "toString", ""]) {
      expect(await run({ action, epicId: "e1", decisionId: "d1" })).toMatchObject({ ok: false });
    }
    expect(writes()).toEqual([]);
  });

  it("says so when Shohin is away, and logs it without the token", async () => {
    const { run, warn } = setup({ get_epic: new Error("boom") });
    expect(await run({ action: "epic", epicId: "e1" })).toMatchObject({ ok: false });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("shn_");
  });
});
