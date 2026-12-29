import { describe, expect, it, vi } from "vitest";
import plugin from "../index.ts";
import { parseTodosShohinConfig, readToken } from "./config.ts";
import { createShohinTodoProvider } from "./provider.ts";
import {
  createShohinCall,
  ShohinTransportError,
  toShohinResult,
  type ShohinCall,
} from "./shohin-client.ts";
import { fromShohinStatus, transitionPath } from "./status.ts";

const config = parseTodosShohinConfig({
  baseUrl: "https://shohin.test/",
  service: { email: "Svc@Example.test", tokenEnv: "SHOHIN_SVC" },
  people: { alice: { email: "alice@example.test", tokenEnv: "SHOHIN_ALICE" } },
});

describe("todos-shohin config", () => {
  it("normalises emails and the base URL", () => {
    expect(config.baseUrl).toBe("https://shohin.test");
    expect(config.service.email).toBe("svc@example.test");
  });

  it("refuses a person who shares the service member's email", () => {
    expect(() =>
      parseTodosShohinConfig({
        baseUrl: "https://shohin.test",
        service: { email: "svc@example.test", tokenEnv: "A" },
        people: { david: { email: "SVC@example.test", tokenEnv: "B" } },
      }),
    ).toThrow(/ambiguous/);
  });

  it("refuses two people with the same email", () => {
    expect(() =>
      parseTodosShohinConfig({
        baseUrl: "https://shohin.test",
        service: { email: "svc@example.test", tokenEnv: "A" },
        people: {
          david: { email: "d@example.test", tokenEnv: "B" },
          dave: { email: "D@example.test", tokenEnv: "C" },
        },
      }),
    ).toThrow(/share an email/);
  });

  it("refuses an empty person key", () => {
    expect(() =>
      parseTodosShohinConfig({
        baseUrl: "https://shohin.test",
        service: { email: "svc@example.test", tokenEnv: "A" },
        people: { "": { email: "d@example.test", tokenEnv: "B" } },
      }),
    ).toThrow(/empty person key/);
  });

  it("refuses an agent who shares an email with a person or the service member", () => {
    const parse = (email: string) =>
      parseTodosShohinConfig({
        baseUrl: "https://shohin.test",
        service: { email: "svc@example.test", tokenEnv: "A" },
        people: { david: { email: "d@example.test", tokenEnv: "B" } },
        agents: { main: { email, tokenEnv: "C" } },
      });
    expect(() => parse("D@example.test")).toThrow(/agents\.main.*people\.david.*share an email/);
    expect(() => parse("svc@example.test")).toThrow(/agents\.main.*ambiguous/);
    expect(parse("monday@ai.shohin.invalid").agents.main?.tokenEnv).toBe("C");
  });

  it("finds no principal for a name that only Object.prototype has", () => {
    expect(config.agents.constructor).toBeUndefined();
    expect(config.people.constructor).toBeUndefined();
  });

  it("allows plain http only to this machine", () => {
    const service = { email: "svc@example.test", tokenEnv: "A" };
    expect(() => parseTodosShohinConfig({ baseUrl: "http://shohin.app", service })).toThrow(
      /https/,
    );
    expect(parseTodosShohinConfig({ baseUrl: "http://localhost:3999", service }).baseUrl).toBe(
      "http://localhost:3999",
    );
    expect(parseTodosShohinConfig({ baseUrl: "http://127.0.0.1:3999", service }).baseUrl).toBe(
      "http://127.0.0.1:3999",
    );
  });

  it("names the missing env var, never a token", () => {
    expect(() => readToken(config.service, {})).toThrow(/SHOHIN_SVC/);
  });
});

describe("transitionPath", () => {
  it("walks Shohin's workflow to reach any open or terminal status", () => {
    expect(transitionPath("backlog", "done")).toEqual(["todo", "in-progress", "in-review", "done"]);
    expect(transitionPath("in-review", "backlog")).toEqual(["in-progress", "todo", "backlog"]);
    expect(transitionPath("todo", "cancelled")).toEqual(["cancelled"]);
    expect(transitionPath("todo", "todo")).toEqual([]);
  });

  it("leaves the Inbox and Planning, and never passes through them", () => {
    expect(transitionPath("planning", "in-progress")).toEqual(["todo", "in-progress"]);
    expect(transitionPath("inbox", "cancelled")).toEqual(["cancelled"]);
    expect(transitionPath("in-progress", "backlog")).toEqual(["todo", "backlog"]);
  });

  it("never jumps straight to done, which Shohin refuses from a token", () => {
    expect(transitionPath("todo", "done")).toEqual(["in-progress", "in-review", "done"]);
  });

  it("reads both as backlog, and names a status it does not know", () => {
    expect(fromShohinStatus("inbox")).toBe("backlog");
    expect(fromShohinStatus("planning")).toBe("backlog");
    expect(() => fromShohinStatus("someday")).toThrow(/"someday"; update the todos-shohin plugin/);
  });
});

describe("Shohin MCP answers", () => {
  it("reads the envelope out of an SSE message, with the replay marker", async () => {
    const fetchImpl = vi.fn(async () => {
      const text = JSON.stringify({ success: true, data: { id: "t1" }, replayed: true });
      const body = `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text }] },
      })}\n\n`;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const call = createShohinCall({
      baseUrl: "https://shohin.test/",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(call("shn_x", "create_task", {})).resolves.toEqual({
      ok: true,
      data: { id: "t1" },
      replayed: true,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://shohin.test/api/mcp");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer shn_x");
  });

  it("keeps the failure code and details, and maps input validation text", () => {
    const fail = JSON.stringify({
      success: false,
      code: "IDEMPOTENCY_CONFLICT",
      error: "used",
      details: { resourceId: "t1" },
    });
    expect(
      toShohinResult({ result: { content: [{ type: "text", text: fail }], isError: true } }),
    ).toEqual({
      ok: false,
      code: "IDEMPOTENCY_CONFLICT",
      error: "used",
      details: { resourceId: "t1" },
    });
    expect(
      toShohinResult({
        result: {
          content: [{ type: "text", text: "Invalid arguments for tool x" }],
          isError: true,
        },
      }),
    ).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
  });

  it("refuses a remote plain-http address before any token is sent", () => {
    expect(() => createShohinCall({ baseUrl: "http://shohin.app" })).toThrow(/https/);
  });

  it("fails loudly on HTTP errors without echoing the body", async () => {
    const call = createShohinCall({
      baseUrl: "https://shohin.test",
      fetchImpl: (async () =>
        new Response("token shn_secret rejected", { status: 401 })) as typeof fetch,
    });
    const error = await call("shn_secret", "get_task", { taskId: "t" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShohinTransportError);
    expect(String(error)).not.toContain("shn_secret");
  });
});

describe("todos-shohin provider", () => {
  it("refuses blocked as unsupported before calling Shohin", async () => {
    const call = vi.fn();
    const provider = createShohinTodoProvider({ config, call, env: { SHOHIN_SVC: "shn_s" } });
    expect(provider.capabilities().statuses).not.toContain("blocked");
    await expect(
      provider.create({
        title: "x",
        status: "blocked",
        priority: "medium",
        ownerPerson: null,
        tags: [],
        links: [],
        createdBy: { kind: "operator" },
      }),
    ).rejects.toMatchObject({ name: "TodoError", code: "unsupported" });
    expect(call).not.toHaveBeenCalled();
  });

  const MEMBERS: Record<string, string> = {
    "m-svc": "svc@example.test",
    "m-alice": "alice@example.test",
    "m-monday": "monday@ai.shohin.invalid",
  };
  const who = (id: unknown) =>
    typeof id === "string" ? { id, email: MEMBERS[id] ?? "stranger@example.test" } : null;
  const TOKENS = { SHOHIN_SVC: "shn_s", SHOHIN_ALICE: "shn_a", SHOHIN_MONDAY: "shn_m" };
  const withAgent = parseTodosShohinConfig({
    baseUrl: "https://shohin.test",
    service: { email: "svc@example.test", tokenEnv: "SHOHIN_SVC" },
    people: { alice: { email: "alice@example.test", tokenEnv: "SHOHIN_ALICE" } },
    agents: { main: { email: "monday@ai.shohin.invalid", tokenEnv: "SHOHIN_MONDAY" } },
  });

  // One task held by a Shohin that answers like the real one for the fields under test.
  function fakeShohin(
    start: Record<string, unknown>,
    replayed = false,
    options: {
      rows?: Array<Record<string, unknown>>;
      reopensTo?: string;
      refuses?: string;
      reminds?: boolean;
    } = {},
  ) {
    const task: Record<string, unknown> = {
      id: "t1",
      title: "x",
      description: null,
      status: "todo",
      priority: "medium",
      dueDate: null,
      completedAt: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      projectId: "p-default",
      assignee: null,
      createdBy: who("m-svc"),
      requestedBy: null,
      assigneeAgentId: null,
      tags: [],
      links: [],
      ...start,
    };
    const tools: Array<[string, Record<string, unknown>]> = [];
    const writes: string[] = [];
    const call = vi.fn(async (token: string, tool: string, args: Record<string, unknown>) => {
      tools.push([tool, args]);
      const ok = (data: unknown) => ({ ok: true as const, data, replayed: false });
      switch (tool) {
        case "create_project":
          if (args.idempotencyKey) {
            return { ok: true as const, data: { id: "p-default" }, replayed: true };
          }
          writes.push(`${tool}:${token}`);
          return ok({
            id: "p1",
            name: args.name,
            kind: "internal",
            status: "active",
            requestedById: args.requestedById ?? null,
          });
        case "list_assignees":
          return ok(Object.keys(MEMBERS).map(who));
        case "get_task":
          return ok({ ...task });
        case "list_tasks":
          return ok({
            tasks: (options.rows ?? [{}]).map((row) => ({ ...task, ...row })),
            nextCursor: null,
          });
        case "add_task_note":
          writes.push(`${tool}:${token}`);
          return ok({
            id: "n1",
            body: args.body,
            createdAt: "2026-12-19T00:00:00.000Z",
            author: who(token === "shn_m" ? "m-monday" : "m-svc"),
            authorAgentId: args.authorAgentId ?? null,
            taskId: "t1",
          });
      }
      writes.push(`${tool}:${token}`);
      if (tool === "transition_task" && args.status === options.refuses) {
        return { ok: false as const, code: "INVALID_TRANSITION", error: "someone else checks it" };
      }
      if (tool === "transition_task") {
        task.status = args.status;
        if (options.reminds && args.status === "in-review") {
          return ok({ ...task, reminder: "Add a picture or PDF (add_task_file)" });
        }
      }
      if (tool === "reopen_task") {
        task.status = options.reopensTo ?? "todo";
      }
      if (tool === "move_task") {
        Object.assign(task, { projectId: args.projectId, status: args.status ?? task.status });
        task.inbox = null;
      }
      if (tool === "create_task") {
        task.createdBy = who({ shn_s: "m-svc", shn_a: "m-alice", shn_m: "m-monday" }[token]);
        task.requestedBy = who(token === "shn_a" ? "m-alice" : args.requestedById);
      }
      if ("assigneeId" in args || "assigneeAgentId" in args) {
        task.assignee = who(args.assigneeId);
        task.assigneeAgentId = args.assigneeAgentId ?? null;
      }
      return { ok: true as const, data: { ...task }, replayed: tool === "create_task" && replayed };
    });
    const warn = vi.fn();
    const provider = createShohinTodoProvider({ config: withAgent, call, env: TOKENS, warn });
    const changes = () => tools.filter(([tool]) => !/^(get_|list_|create_project)/.test(tool));
    return { call, provider, tools, writes, task, warn, changes };
  }
  const record = {
    title: "Call the plumber",
    status: "todo" as const,
    priority: "medium" as const,
    tags: [],
    links: [],
  };

  it("creates a person's task with the acting agent's token, requested by the person", async () => {
    const { provider, writes, tools } = fakeShohin({});
    const { todo, created } = await provider.create({
      ...record,
      ownerPerson: "alice",
      projectId: "p1",
      createdBy: { kind: "agent", id: "main" },
    });
    expect(created).toBe(true);
    expect(writes).toEqual(["create_task:shn_m"]);
    expect(tools.find(([tool]) => tool === "create_task")?.[1].requestedById).toBe("m-alice");
    expect(todo).toMatchObject({
      ownerPerson: "alice",
      createdBy: { kind: "agent", id: "main" },
      status: "todo",
    });
    expect(todo.providerUrl).toBe("https://shohin.test/dashboard/tasks/t1");
  });

  it("creates with the person's own token when the person acts, naming no requester", async () => {
    const { provider, writes, tools } = fakeShohin({});
    const { todo } = await provider.create({
      ...record,
      ownerPerson: "alice",
      createdBy: { kind: "person", id: "alice" },
    });
    expect(writes).toEqual(["create_task:shn_a"]);
    expect(tools.find(([tool]) => tool === "create_task")?.[1]).not.toHaveProperty("requestedById");
    expect(todo.ownerPerson).toBe("alice");
  });

  it("writes as the service member for an agent with no token, and for the operator", async () => {
    for (const createdBy of [
      { kind: "agent" as const, id: "ops" },
      { kind: "operator" as const },
    ]) {
      const { provider, writes, tools } = fakeShohin({});
      const { todo } = await provider.create({
        ...record,
        ownerPerson: "alice",
        projectId: "p1",
        createdBy,
      });
      expect(writes).toEqual(["create_task:shn_s"]);
      expect(tools.find(([tool]) => tool === "create_task")?.[1].requestedById).toBe("m-alice");
      expect(todo.ownerPerson).toBe("alice");
    }
  });

  it("works on without the default project once someone deleted it in Shohin", async () => {
    const shohin = fakeShohin({ projectId: "p2", requestedBy: who("m-alice") });
    const provider = createShohinTodoProvider({
      config: withAgent,
      env: TOKENS,
      call: async (token, tool, args) =>
        tool === "create_project"
          ? { ok: false, code: "NOT_FOUND", error: "Project not found" }
          : shohin.call(token, tool, args),
    });
    const listed = await provider.list({ visibility: { ownerPerson: "alice" } });
    expect(listed.items).toMatchObject([{ id: "t1", projectId: "p2" }]);

    const record = {
      title: "Ring the bank",
      status: "todo" as const,
      priority: "medium" as const,
      ownerPerson: "alice",
      tags: [],
      links: [],
    };
    await expect(
      provider.create({ ...record, ownerPerson: null, createdBy: { kind: "operator" } }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    await expect(provider.update("t1", { projectId: "" })).rejects.toMatchObject({
      code: "invalid-input",
    });
    expect(shohin.writes).toEqual([]);
  });

  it("makes every edit with the author's token", async () => {
    const { provider, writes } = fakeShohin({});
    const patch = { status: "in_progress" as const, title: "y", projectId: "p2" };
    await provider.forAuthor?.({ kind: "agent", id: "main" }).update("t1", patch);
    expect(writes).toEqual(["transition_task:shn_m", "update_task:shn_m", "move_task:shn_m"]);
    writes.length = 0;
    await provider.forAuthor?.({ kind: "person", id: "alice" }).update("t1", { title: "z" });
    await provider.update("t1", { title: "z" });
    expect(writes).toEqual(["update_task:shn_a", "update_task:shn_s"]);
  });

  it("creates a project as the agent, owned by the person it acts for", async () => {
    const { provider, writes } = fakeShohin({});
    const project = await provider
      .forAuthor?.({ kind: "agent", id: "main" })
      .createProject({ name: "House", ownerPerson: "alice" });
    expect(writes).toEqual(["create_project:shn_m"]);
    expect(project).toMatchObject({ name: "House", ownerPerson: "alice" });
  });

  it("assigns an agent as its Shohin member, or by name when it has none", async () => {
    const { provider, tools } = fakeShohin({});
    expect((await provider.update("t1", { assigneeAgent: "main" }))?.assigneeAgent).toBe("main");
    expect((await provider.update("t1", { assigneeAgent: "ops" }))?.assigneeAgent).toBe("ops");
    expect(tools.filter(([tool]) => tool === "update_task").map(([, args]) => args)).toEqual([
      { taskId: "t1", assigneeId: "m-monday" },
      { taskId: "t1", assigneeAgentId: "ops" },
    ]);
  });

  it("clears an agent assigned as a Shohin member, but not when only the person is cleared", async () => {
    const { provider } = fakeShohin({ assignee: who("m-monday") });
    expect((await provider.update("t1", { assigneePerson: null }))?.assigneeAgent).toBe("main");
    expect((await provider.update("t1", { assigneeAgent: null }))?.assigneeAgent).toBeUndefined();
  });

  it("lists an agent's tasks assigned to its member and those assigned by name before", async () => {
    const { provider, tools } = fakeShohin({});
    const listArgs = () => tools.findLast(([tool]) => tool === "list_tasks")?.[1];
    await provider.list({ visibility: { ownerPerson: "alice", unownedAssigneeAgent: "main" } });
    expect(listArgs()?.anyOf).toEqual([
      { requestedById: "m-alice" },
      { requestedById: null, assigneeAgentId: "main" },
      { requestedById: null, assigneeId: "m-monday" },
    ]);
    await provider.list({
      visibility: { ownerPerson: "alice", assigneePerson: "alice", unownedAssigneeAgent: "main" },
      assigneeAgent: "main",
    });
    expect(listArgs()?.anyOf).toEqual([
      { requestedById: "m-alice", assigneeAgentId: "main" },
      { requestedById: "m-alice", assigneeId: "m-monday" },
      { requestedById: null, assigneeAgentId: "main" },
      { requestedById: null, assigneeId: "m-monday" },
    ]);
    await provider.list({ visibility: { all: true }, assigneeAgent: "main" });
    expect(listArgs()?.anyOf).toEqual([{ assigneeAgentId: "main" }, { assigneeId: "m-monday" }]);
    await provider.list({ visibility: { all: true }, assigneeAgent: "ops" });
    expect(listArgs()?.anyOf).toEqual([{ assigneeAgentId: "ops" }]);
  });

  it("signs an agent's note with its own member, or by name through the service", async () => {
    const { provider, tools, writes } = fakeShohin({});
    const main = { kind: "agent" as const, id: "main" };
    const ops = { kind: "agent" as const, id: "ops" };
    expect((await provider.addNote("t1", { author: main, text: "hi" }))?.author).toEqual(main);
    expect((await provider.addNote("t1", { author: ops, text: "hi" }))?.author).toEqual(ops);
    expect(writes).toEqual(["add_task_note:shn_m", "add_task_note:shn_s"]);
    const notes = tools.filter(([tool]) => tool === "add_task_note").map(([, args]) => args);
    expect(notes).toEqual([
      { taskId: "t1", body: "hi" },
      { taskId: "t1", body: "hi", authorAgentId: "ops" },
    ]);
  });

  it("refuses to read tasks from a Shohin that does not say who asked for them", async () => {
    const { provider } = fakeShohin({ requestedBy: undefined });
    await expect(provider.get("t1")).rejects.toThrow(/requested by.*update Shohin/i);
  });

  it("keeps a person assignee when the patch clears the agent assignee", async () => {
    const { provider, tools } = fakeShohin({
      assignee: { id: "m-alice", email: "alice@example.test" },
    });
    const todo = await provider.update("t1", { assigneeAgent: null });
    expect(tools.some(([tool]) => tool === "update_task")).toBe(false);
    expect(todo?.assigneePerson).toBe("alice");
  });

  it("answers a replayed create with the stored task, never re-walking its status", async () => {
    // Created at in_progress, since moved back to todo: a replay must not move it again.
    const { provider, tools } = fakeShohin({ status: "todo" }, true);
    const { todo, created } = await provider.create({
      title: "x",
      status: "in_progress",
      priority: "medium",
      ownerPerson: null,
      tags: [],
      links: [],
      createdBy: { kind: "operator" },
      idempotencyKey: "k1",
    });
    expect(created).toBe(false);
    expect(todo.status).toBe("todo");
    expect(tools.some(([tool]) => tool === "transition_task")).toBe(false);
  });

  it("refuses a note by a person with no Shohin token instead of writing it as the service", async () => {
    const { provider, tools } = fakeShohin({});
    await expect(
      provider.addNote("t1", { author: { kind: "person", id: "mallory" }, text: "hi" }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    await expect(
      provider.addNote("t1", { author: { kind: "person", id: "" }, text: "hi" }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(tools.some(([tool]) => tool === "add_task_note")).toBe(false);
  });

  it("walks the status before editing fields, so a refused transition edits nothing", async () => {
    const { provider, tools } = fakeShohin({});
    await provider.update("t1", { status: "in_progress", title: "y" });
    const order = tools
      .map(([tool]) => tool)
      .filter((t) => t !== "get_task" && t !== "create_project");
    expect(order).toEqual(["transition_task", "update_task"]);
  });

  it("saves links before the move, so a refused one keeps them", async () => {
    const { provider, changes } = fakeShohin({}, false, { refuses: "in-review" });
    const links = [{ kind: "url", ref: "r", url: "https://example.test/r" }];
    await expect(
      provider.update("t1", { status: "in_review", links, title: "y" }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(changes()).toEqual([
      ["update_task", { taskId: "t1", links }],
      ["transition_task", { taskId: "t1", status: "in-progress" }],
      ["transition_task", { taskId: "t1", status: "in-review" }],
    ]);
  });

  it("tells an agent, and nobody else, that people will see nothing to look at", async () => {
    const agent = { kind: "agent" as const, id: "main" };
    const inReview = { status: "in_review" as const };
    const asked = () => fakeShohin({}, false, { reminds: true }).provider;
    expect(await asked().forAuthor(agent).update("t1", inReview)).toMatchObject({
      status: "in_review",
      // Some agents have todos but not the other tool, and Shohin's own tools never reach one.
      reminder: expect.not.stringMatching(/todos_show_work|add_task_file/),
    });
    const made = await asked().create({
      ...record,
      ...inReview,
      ownerPerson: null,
      createdBy: agent,
    });
    expect(made.todo).toHaveProperty("reminder");
    // Shohin asks on the way into review, then refuses to let an agent finish its own work.
    const finished = await fakeShohin({}, false, {
      reminds: true,
      refuses: "done",
    }).provider.create({ ...record, status: "done", ownerPerson: null, createdBy: agent });
    expect(finished.todo).toMatchObject({ status: "in_review", reminder: expect.any(String) });
    expect(await asked().update("t1", inReview)).not.toHaveProperty("reminder");
    const shown = fakeShohin({}).provider.forAuthor(agent);
    expect(await shown.update("t1", inReview)).not.toHaveProperty("reminder");
  });

  it("leaves work Shohin won't let its author finish in review", async () => {
    const own = fakeShohin({}, false, { refuses: "done" });
    const { todo, created } = await own.provider.create({
      ...record,
      status: "done",
      ownerPerson: null,
      createdBy: { kind: "operator" },
    });
    expect([created, todo.status]).toEqual([true, "in_review"]);
    expect(own.warn.mock.calls[0]?.[0]).toContain("someone else checks it");
    await expect(own.provider.update("t1", { status: "done" })).rejects.toMatchObject({
      code: "invalid-input",
      message: expect.stringContaining("someone else checks it"),
    });
  });

  describe("Inbox, Planning and unknown statuses", () => {
    const inbox = { status: "inbox", inbox: "internal", projectId: "p-hidden" };
    const all = { visibility: { all: true as const } };

    it("opens an Inbox and a Planning task as backlog", async () => {
      expect(
        await fakeShohin({ status: "planning", projectId: "p1" }).provider.get("t1"),
      ).toMatchObject({ status: "backlog", projectId: "p1" });
      const note = await fakeShohin(inbox).provider.get("t1");
      expect(note?.status).toBe("backlog");
      expect(note).not.toHaveProperty("projectId");
    });

    it("edits one without moving it, also when the edit repeats the status it shows", async () => {
      for (const start of [inbox, { status: "planning" }]) {
        const { provider, changes } = fakeShohin(start);
        const todo = await provider.update("t1", { title: "y", status: "backlog" });
        expect(changes()).toEqual([["update_task", { taskId: "t1", title: "y" }]]);
        expect(todo?.status).toBe("backlog");
      }
    });

    it("walks a Planning task out through todo, where Shohin asks for its plan", async () => {
      const { provider, changes } = fakeShohin({ status: "planning" });
      await provider.update("t1", { status: "in_progress" });
      expect(changes().map(([, args]) => args.status)).toEqual(["todo", "in-progress"]);
    });

    it("gives an Inbox task its project before starting it", async () => {
      const { provider, changes } = fakeShohin(inbox);
      await provider.update("t1", { status: "in_progress", projectId: "p1" });
      expect(changes()).toEqual([
        ["move_task", { taskId: "t1", projectId: "p1", status: "todo" }],
        ["transition_task", { taskId: "t1", status: "in-progress" }],
      ]);
    });

    it("saves links before the move out of the Inbox", async () => {
      const { provider, changes } = fakeShohin(inbox);
      const links = [{ kind: "url", ref: "r", url: "https://example.test/r" }];
      await provider.update("t1", { status: "todo", projectId: "p1", links });
      expect(changes()).toEqual([
        ["update_task", { taskId: "t1", links }],
        ["move_task", { taskId: "t1", projectId: "p1", status: "todo" }],
      ]);
    });

    it("moves an Inbox task into a project as backlog, and a planned one still in Planning", async () => {
      const moved = async (start: Record<string, unknown>) => {
        const { provider, changes } = fakeShohin(start);
        await provider.update("t1", { projectId: "p1" });
        return changes();
      };
      expect(await moved(inbox)).toEqual([
        ["move_task", { taskId: "t1", projectId: "p1", status: "backlog" }],
      ]);
      expect(await moved({ ...inbox, status: "planning" })).toEqual([
        ["move_task", { taskId: "t1", projectId: "p1", status: "planning" }],
      ]);
    });

    it("moves and starts a planned Inbox task in one call, so a refusal moves nothing", async () => {
      const { provider, changes } = fakeShohin({ ...inbox, status: "planning" });
      await provider.update("t1", { status: "todo", projectId: "p1" });
      expect(changes()).toEqual([["move_task", { taskId: "t1", projectId: "p1", status: "todo" }]]);
    });

    it("leaves an Inbox task where it is when asked for no project", async () => {
      const { provider, changes } = fakeShohin(inbox);
      await provider.update("t1", { projectId: "" });
      expect(changes()).toEqual([]);
    });

    it("reopens a task whose plan was never approved into Planning, without failing", async () => {
      const { provider, changes } = fakeShohin({ status: "cancelled" }, false, {
        reopensTo: "planning",
      });
      expect((await provider.update("t1", { status: "todo" }))?.status).toBe("backlog");
      expect(changes().map(([tool]) => tool)).toEqual(["reopen_task"]);
    });

    it("leaves a task with an unknown status out of the list and says so once", async () => {
      const { provider, warn } = fakeShohin({}, false, {
        rows: [{ id: "a" }, { id: "b", status: "someday" }, { id: "c", status: "planning" }],
      });
      const { items } = await provider.list(all);
      expect(items.map((item) => [item.id, item.status])).toEqual([
        ["a", "todo"],
        ["c", "backlog"],
      ]);
      await provider.list(all);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/"someday".*first: b/);
    });

    it("still fails a list for any other reason", async () => {
      const { provider } = fakeShohin({ requestedBy: undefined });
      await expect(provider.list(all)).rejects.toThrow(/requested by/);
    });

    it("changes nothing on a task whose status it does not know", async () => {
      const { provider, changes } = fakeShohin({ status: "someday" });
      await expect(provider.update("t1", { title: "y" })).rejects.toThrow(/someday/);
      expect(changes()).toEqual([]);
    });
  });
});

describe("todos-shohin plugin", () => {
  it("registers one todos provider from plugin config", () => {
    const registerTodoProvider = vi.fn();
    const registerCli = vi.fn();
    const registerTool = vi.fn();
    const registerService = vi.fn();
    plugin.register({
      pluginConfig: {
        baseUrl: "https://shohin.test",
        service: { email: "svc@example.test", tokenEnv: "SHOHIN_SVC" },
      },
      registerTodoProvider,
      registerCli,
      registerTool,
      registerService,
    } as never);
    expect(registerTodoProvider).toHaveBeenCalledTimes(1);
    expect(registerTodoProvider.mock.calls[0]?.[0]).toMatchObject({ id: "todos-shohin" });
    expect(registerCli.mock.calls[0]?.[1]).toEqual({ commands: ["shohin-token"] });
    expect(registerService).toHaveBeenCalledTimes(1);
    // An ordinary chat never sees the tools of a started task.
    expect(registerTool.mock.calls[0]?.[0]({ sessionKey: "agent:main:main" })).toBeNull();
  });
});

describe("personal projects", () => {
  const env = { SHOHIN_SVC: "svc", SHOHIN_ALICE: "alice", SHOHIN_MAIN: "main" };
  const personalConfig = parseTodosShohinConfig({
    baseUrl: "https://shohin.test/",
    service: { email: "svc@example.test", tokenEnv: "SHOHIN_SVC" },
    people: {
      alice: {
        email: "alice@example.test",
        tokenEnv: "SHOHIN_ALICE",
      },
    },
    agents: { main: { email: "monday@ai.test", tokenEnv: "SHOHIN_MAIN" } },
    defaultProjectId: "default",
  });
  const who = { id: "u-alice", email: "alice@example.test" };
  const task = (id: string, projectId: string) => ({
    id,
    title: id,
    description: null,
    status: "todo",
    priority: "medium",
    dueDate: null,
    completedAt: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    projectId,
    assignee: null,
    createdBy: who,
    requestedBy: who,
    assigneeAgentId: null,
    tags: [],
    links: [],
  });

  const MONDAY_ON = { id: "u-main", name: "Monday", email: "Monday@ai.test", on: true };

  /** Like Shohin: only Alice's token reaches the personal project and its task. */
  function fakeShohin(
    options: {
      move?: { code: string; error: string };
      projects?: Array<Record<string, unknown> & { kind: string }>;
      inbox?: Awaited<ReturnType<ShohinCall>>;
      myAgents?: Awaited<ReturnType<ShohinCall>> | Error;
    } = {},
  ) {
    const calls: Array<{ token: string; tool: string; args: Record<string, unknown> }> = [];
    const call = async (token: string, tool: string, args: Record<string, unknown>) => {
      calls.push({ token, tool, args });
      const ok = (data: unknown) => ({ ok: true as const, data, replayed: false });
      const missing = { ok: false as const, code: "NOT_FOUND", error: "Task not found" };
      const mine = token === "alice";
      switch (tool) {
        case "list_assignees":
          return ok([who, { id: "u-main", email: "monday@ai.test" }]);
        case "list_my_agents":
          if (options.myAgents instanceof Error) {
            throw options.myAgents;
          }
          return options.myAgents ?? ok({ agents: mine ? [MONDAY_ON] : [] });
        case "list_projects": {
          if (options.projects) {
            const wanted = args.scope === "personal";
            return ok(
              options.projects.filter(
                (row) => (row.kind === "personal") === wanted && (!wanted || mine),
              ),
            );
          }
          const home = { id: "home", name: "Home", kind: "personal", status: "active" };
          const site = { id: "site", name: "Website", kind: "internal", status: "active" };
          return ok(
            args.scope === "personal"
              ? mine
                ? [{ ...home, requestedById: who.id }]
                : []
              : [{ ...site, requestedById: who.id }],
          );
        }
        case "list_tasks": {
          const rows = [
            ...(args.scope === "personal" ? [] : [task("shared", "site")]),
            ...(mine && args.scope !== "organization" ? [task("private", "home")] : []),
          ];
          return ok({ tasks: rows, nextCursor: null });
        }
        case "get_task":
          if (args.taskId === "note" && mine) {
            return ok({ ...task("note", "hidden"), status: "inbox", inbox: "personal" });
          }
          return args.taskId === "shared"
            ? ok(task("shared", "site"))
            : args.taskId === "private" && mine
              ? ok(task("private", "home"))
              : missing;
        case "add_to_inbox":
          return options.inbox ?? ok({ id: "i1" });
        case "create_task":
          return ok(task("new", String(args.projectId)));
        case "add_task_note":
          return ok({
            id: "n1",
            body: args.body,
            createdAt: "2026-12-22T00:00:00.000Z",
            author: who,
            authorAgentId: args.authorAgentId ?? null,
            taskId: args.taskId,
          });
        case "move_task":
          return options.move
            ? { ok: false as const, ...options.move }
            : ok(task(String(args.taskId), String(args.projectId)));
        default:
          return ok(task(String(args.taskId), "home"));
      }
    };
    return { calls, provider: createShohinTodoProvider({ config: personalConfig, call, env }) };
  }
  const visibility = { ownerPerson: "alice" };
  const monday = { kind: "agent", id: "main" } as const;

  it("opens them to the person and the agents they switched on, asking Shohin once", async () => {
    const { calls, provider } = fakeShohin();
    const asked = () => calls.filter((entry) => entry.tool === "list_my_agents");
    expect(await provider.forPersonal({ person: "alice" })?.get("private")).not.toBeNull();
    expect(asked()).toEqual([]);
    const view = provider.forPersonal({ person: "alice", agentId: "main" })!;
    expect(await view.get("private")).toMatchObject({ personal: true });
    await view.forAuthor(monday).update("private", { title: "x" });
    expect(asked()).toEqual([{ token: "alice", tool: "list_my_agents", args: {} }]);
    expect(provider.forPersonal({ person: "bob" })).toBeUndefined();
  });

  const answer = (...agents: object[]) => ({
    ok: true as const,
    data: { agents },
    replayed: false,
  });
  it.each([
    ["switched off", "main", answer({ ...MONDAY_ON, on: false })],
    ["not in the list", "main", answer({ ...MONDAY_ON, email: "other@ai.test" })],
    ["without its own member", "legal", answer(MONDAY_ON)],
    ["when Shohin refuses", "main", { ok: false as const, code: "ERROR", error: "Unknown tool" }],
    ["when the answer makes no sense", "main", { ok: true as const, data: [], replayed: false }],
    ["when Shohin is away", "main", new Error("HTTP 503")],
  ])("shows an agent only work: %s", async (_why, agentId, myAgents) => {
    const { calls, provider } = fakeShohin({ myAgents });
    const view = provider.forPersonal({ person: "alice", agentId })!;
    const ids = async (query: { personal?: boolean }) =>
      (await view.list({ visibility, ...query })).items.map((row) => row.id);
    expect(await ids({})).toEqual(["shared"]);
    expect(await ids({ personal: true })).toEqual([]);
    expect(await view.get("private")).toBeNull();
    expect(await view.getProject("home")).toBeNull();
    expect((await view.listProjects(visibility)).map((row) => row.id)).toEqual(["site"]);
    const author = { kind: "agent", id: agentId } as const;
    expect(await view.forAuthor(author).update("private", { title: "x" })).toBeNull();
    const asAlice = calls.filter((entry) => entry.token === "alice").map((entry) => entry.tool);
    expect(asAlice.filter((tool) => tool !== "list_my_agents")).toEqual([]);
  });

  it("lists nothing personal in the plain provider", async () => {
    const { provider, calls } = fakeShohin();
    expect((await provider.list({ visibility })).items.map((row) => row.id)).toEqual(["shared"]);
    expect(await provider.get("private")).toBeNull();
    expect((await provider.listProjects({ all: true })).map((row) => row.id)).toEqual(["site"]);
    expect(await provider.getProject("home")).toBeNull();
    expect(calls.every((entry) => entry.token === "svc")).toBe(true);
  });

  it("marks personal rows and projects, and filters by side", async () => {
    const view = fakeShohin().provider.forPersonal({ person: "alice" })!;
    const list = async (query: { personal?: boolean }) =>
      (await view.list({ visibility, ...query })).items;
    expect(await list({})).toMatchObject([{ id: "shared" }, { id: "private", personal: true }]);
    expect((await list({}))[0]).not.toHaveProperty("personal");
    expect((await list({ personal: true })).map((row) => row.id)).toEqual(["private"]);
    expect((await list({ personal: false })).map((row) => row.id)).toEqual(["shared"]);
    expect(await view.listProjects(visibility)).toMatchObject([
      { id: "site" },
      { id: "home", name: "Home", ownerPerson: "alice", personal: true },
    ]);
  });

  it("writes personal tasks as the person and shared ones as the agent", async () => {
    const { provider, calls } = fakeShohin();
    const view = provider.forPersonal({ person: "alice", agentId: "main" })!;
    const writer = view.forAuthor(monday);
    const last = (tool: string) => calls.findLast((entry) => entry.tool === tool);

    await writer.update("private", { title: "x" });
    expect(last("update_task")?.token).toBe("alice");
    await writer.update("shared", { title: "x" });
    expect(last("update_task")?.token).toBe("main");

    await view.addNote("private", { author: monday, text: "hi" });
    expect(last("add_task_note")).toMatchObject({
      token: "alice",
      args: { authorAgentId: "main" },
    });
    await view.addNote("shared", { author: monday, text: "hi" });
    expect(last("add_task_note")?.token).toBe("main");
    expect(last("add_task_note")?.args).not.toHaveProperty("authorAgentId");

    const input = {
      title: "New",
      status: "todo",
      priority: "medium",
      ownerPerson: "alice",
      tags: [],
      links: [],
      createdBy: monday,
    } as const;
    const made = await view.create({ ...input, tags: [], links: [], projectId: "home" });
    expect(made.todo).toMatchObject({ projectId: "home", personal: true });
    expect(last("create_task")?.token).toBe("alice");
    expect(last("create_task")?.args).not.toHaveProperty("requestedById");
    await view.create({ ...input, tags: [], links: [], projectId: "site" });
    expect(last("create_task")).toMatchObject({
      token: "main",
      args: { requestedById: "u-alice" },
    });
  });

  const suggestion = {
    title: "Book the dentist",
    description: "Before school starts",
    status: "backlog",
    priority: "medium",
    ownerPerson: "alice",
    assigneeAgent: "legal",
    tags: ["suggested"],
    links: [],
    createdBy: { kind: "agent", id: "legal" },
    idempotencyKey: "k1",
  } as const;
  const sent = () => ({ ...suggestion, tags: ["suggested"], links: [] });

  it("saves an agent's task without a project in the person's own Inbox, with their token", async () => {
    const { calls, provider } = fakeShohin();
    const { todo, created } = await provider.create(sent());
    expect(created).toBe(true);
    const writes = calls.filter((entry) => /^(create|add|update)_/.test(entry.tool));
    expect(writes).toEqual([
      {
        token: "alice",
        tool: "add_to_inbox",
        args: {
          title: "Book the dentist",
          description: "Before school starts\n\nSaved by legal. To be done by legal.",
          personal: true,
          idempotencyKey: "k1",
        },
      },
      {
        token: "alice",
        tool: "update_task",
        args: { taskId: "i1", tags: ["suggested"], links: [], priority: "medium" },
      },
    ]);
    expect(todo).toMatchObject({ id: "i1", ownerPerson: "alice", personal: true });
    expect(todo).toHaveProperty("reminder", expect.stringContaining("own Inbox"));
  });

  it("answers a repeat with what the agent sent, not what the person made of it", async () => {
    for (const inbox of [
      { ok: true as const, data: { id: "i1", title: "Her secret edit" }, replayed: true },
      {
        ok: false as const,
        code: "IDEMPOTENCY_CONFLICT",
        error: "used",
        details: { resourceId: "i1" },
      },
    ]) {
      const { calls, provider } = fakeShohin({ inbox });
      const { todo, created } = await provider.create(sent());
      expect(created).toBe(false);
      expect(todo).toMatchObject({ id: "i1", title: "Book the dentist" });
      expect(calls.some((entry) => entry.tool === "update_task")).toBe(false);
    }
  });

  it("shows suggestions waiting in the Inbox to the person alone", async () => {
    const asked = async (agentId?: string) => {
      const { calls, provider } = fakeShohin();
      const view = provider.forPersonal({ person: "alice", ...(agentId ? { agentId } : {}) });
      await view?.list({ visibility, statuses: ["backlog", "todo"], tag: "suggested" });
      return calls.find((entry) => entry.tool === "list_tasks")?.args.status;
    };
    expect(await asked()).toEqual(["backlog", "todo", "inbox"]);
    expect(await asked("main")).toEqual(["backlog", "todo"]);
  });

  it("files a kept suggestion in the person's default personal project", async () => {
    const { calls, provider } = fakeShohin({
      projects: [{ id: "home", name: "Home", kind: "personal", isDefaultPersonal: true }],
    });
    const writer = provider
      .forPersonal({ person: "alice" })!
      .forAuthor({ kind: "person", id: "alice" });
    await writer.update("note", { status: "todo", tags: [] });
    expect(calls.find((entry) => entry.tool === "move_task")).toMatchObject({
      token: "alice",
      args: { taskId: "note", projectId: "home", status: "todo" },
    });
    calls.length = 0;
    await writer.update("note", { status: "cancelled" });
    expect(calls.some((entry) => entry.tool === "move_task")).toBe(false);
  });

  it("opens a note in the person's own Inbox to them alone, as personal", async () => {
    const { calls, provider } = fakeShohin();
    const theirs = provider.forPersonal({ person: "alice" });
    expect(await theirs?.get("note")).toMatchObject({ personal: true, status: "backlog" });
    // Its project is hidden, so "no project" is no move and the title may change with it.
    await theirs
      ?.forAuthor({ kind: "person", id: "alice" })
      .update("note", { title: "y", projectId: "" });
    expect(calls.find((entry) => entry.tool === "update_task")?.token).toBe("alice");
    expect(calls.some((entry) => entry.tool === "move_task")).toBe(false);

    const helper = provider.forPersonal({ person: "alice", agentId: "main" });
    expect(await helper?.get("note")).toBeNull();
    expect(await helper?.forAuthor(monday).update("note", { title: "z" })).toBeNull();
    expect(await helper?.addNote("note", { author: monday, text: "hi" })).toBeNull();
    expect(await helper?.listNotes("note")).toEqual([]);
  });

  it("moves a person's task across the personal line both ways, with their own token", async () => {
    const { provider, calls } = fakeShohin();
    const writer = provider
      .forPersonal({ person: "alice" })!
      .forAuthor({ kind: "person", id: "alice" });
    for (const [id, projectId] of [
      ["shared", "home"],
      ["private", "site"],
    ] as const) {
      await writer.update(id, { projectId });
      expect(calls.findLast((entry) => entry.tool === "move_task")).toEqual({
        token: "alice",
        tool: "move_task",
        args: { taskId: id, projectId },
      });
    }
  });

  it("refuses an assistant's move across the line before it changes anything", async () => {
    const { provider, calls } = fakeShohin();
    const writer = provider.forPersonal({ person: "alice", agentId: "main" })!.forAuthor(monday);
    const cross = [
      ["shared", "home"],
      ["private", "site"],
      ["private", ""],
    ] as const;
    for (const [id, projectId] of cross) {
      const error = await writer.update(id, { title: "x", projectId }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "invalid-input" });
      expect(String(error)).toMatch(/only the person can move/);
    }
    expect(calls.some((entry) => /update|move|transition/.test(entry.tool))).toBe(false);
  });

  it("takes a move across the line only on its own, so a refusal changes nothing", async () => {
    const { provider, calls } = fakeShohin();
    const writer = provider
      .forPersonal({ person: "alice" })!
      .forAuthor({ kind: "person", id: "alice" });
    await expect(
      writer.update("private", { projectId: "site", status: "done", title: "x" }),
    ).rejects.toMatchObject({
      code: "invalid-input",
      message: expect.stringMatching(/on its own/),
    });
    expect(calls.some((entry) => /update|move|transition/.test(entry.tool))).toBe(false);
  });

  it.each([
    ["FORBIDDEN", "Only the person who asked for this task can move it"],
    ["BILLING_NOT_ALLOWED", "Invoiced time cannot move"],
    ["PERSONAL_PROJECT_OWNER", "Someone else has logged time on this task"],
    ["ASSIGNEE_NOT_ALLOWED", "Someone else owns a decision on this task"],
    ["INVALID_HIERARCHY", "Only a top-level task can move"],
    ["DEPENDENCY_PROJECT_MISMATCH", "Dependencies must stay within one project"],
  ])("passes on Shohin's reason for refusing a move (%s)", async (code, reason) => {
    const { provider } = fakeShohin({ move: { code, error: reason } });
    const writer = provider
      .forPersonal({ person: "alice" })!
      .forAuthor({ kind: "person", id: "alice" });
    await expect(writer.update("shared", { projectId: "home" })).rejects.toMatchObject({
      code: "invalid-input",
      message: reason,
    });
  });

  it("says whose each project is and which personal one is the default", async () => {
    const { provider } = fakeShohin({
      projects: [
        { id: "p", name: "Personal", kind: "personal", companyName: null, isDefaultPersonal: true },
        { id: "home", name: "Home", kind: "personal", companyName: null, isDefaultPersonal: false },
        { id: "site", name: "Website", kind: "internal", companyName: null },
        { id: "uplift", name: "Uplift", kind: "client", companyName: "Alto" },
        { id: "old", name: "From an older Shohin", kind: "client" },
      ],
    });
    const rows = await provider.forPersonal({ person: "alice" })!.listProjects({ all: true });
    const row = (id: string) => rows.find((project) => project.id === id);
    expect(row("p")).toMatchObject({ personal: true, isDefault: true });
    expect(row("home")).not.toHaveProperty("isDefault");
    expect(row("site")).toMatchObject({ companyName: null });
    expect(row("uplift")).toMatchObject({ companyName: "Alto" });
    expect(row("old")).not.toHaveProperty("companyName");
  });

  it("hides a personal task delegated to the service member", async () => {
    const delegated = { ...task("theirs", "secret"), delegated: true };
    const call = async (_token: string, tool: string, args: Record<string, unknown>) => {
      const data =
        tool === "list_tasks"
          ? // Shohin leaves personal tasks out only when asked for organization ones.
            { tasks: args.scope === "organization" ? [] : [delegated], nextCursor: null }
          : tool === "get_task"
            ? delegated
            : [who];
      return { ok: true as const, data, replayed: false };
    };
    const provider = createShohinTodoProvider({ config: personalConfig, call, env });
    expect((await provider.list({ visibility: { all: true } })).items).toEqual([]);
    expect(await provider.get("theirs")).toBeNull();
    expect(await provider.update("theirs", { title: "x" })).toBeNull();
  });

  it("refuses to edit the fields of someone else's personal task before moving its status", async () => {
    const tools: string[] = [];
    const call = async (_token: string, tool: string) => {
      tools.push(tool);
      const data =
        tool === "get_task"
          ? { ...task("theirs", "secret"), delegated: true }
          : tool === "list_projects"
            ? [{ id: "home", name: "Home", kind: "personal", status: "active" }]
            : [who];
      return { ok: true as const, data, replayed: false };
    };
    const view = createShohinTodoProvider({ config: personalConfig, call, env }).forPersonal({
      person: "alice",
    })!;
    await expect(view.update("theirs", { status: "done", title: "x" })).rejects.toMatchObject({
      code: "invalid-input",
    });
    // Both projects are personal, but the task isn't hers to move.
    await expect(
      view.update("theirs", { status: "done", projectId: "home" }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(tools).not.toContain("transition_task");
  });

  it("keeps a colleague's personal task from the agents of the person it is assigned to", async () => {
    const theirs = { ...task("theirs", "secret"), delegated: true };
    const call = async (_token: string, tool: string) => {
      const data =
        tool === "list_my_agents"
          ? { agents: [MONDAY_ON] }
          : tool === "list_tasks"
            ? { tasks: [theirs, task("mine", "home")], nextCursor: "next" }
            : tool === "get_task"
              ? theirs
              : tool === "list_projects"
                ? [{ id: "home", name: "Home", kind: "personal", status: "active" }]
                : [who];
      return { ok: true as const, data, replayed: false };
    };
    const provider = createShohinTodoProvider({ config: personalConfig, call, env });
    const alone = provider.forPersonal({ person: "alice" })!;
    expect((await alone.list({ visibility })).items.map((row) => row.id)).toEqual([
      "theirs",
      "mine",
    ]);
    expect(await alone.get("theirs")).toMatchObject({ personal: true });

    // Alice let main in. The colleague who owns the task did not.
    const helped = provider.forPersonal({ person: "alice", agentId: "main" })!;
    const page = await helped.list({ visibility });
    expect(page.items.map((row) => row.id)).toEqual(["mine"]);
    expect(page.nextCursor).toBe("next");
    expect(await helped.get("theirs")).toBeNull();
    expect(await helped.update("theirs", { status: "done" })).toBeNull();
    expect(await helped.listNotes("theirs")).toEqual([]);
    expect(await helped.addNote("theirs", { author: monday, text: "x" })).toBeNull();
  });

  describe("task text", () => {
    const setup = (stored: Record<string, unknown>, refuse?: string) => {
      const writes: { token: string; tool: string; args: Record<string, unknown> }[] = [];
      const call: ShohinCall = async (token, tool, args) => {
        if (tool === "tick_task_item" || tool === "update_task") {
          writes.push({ token, tool, args });
          if (refuse) {
            return { ok: false, code: "CONFLICT", error: refuse };
          }
        }
        const data =
          tool === "get_task"
            ? { ...task("theirs", "secret"), ...stored }
            : tool === "list_projects"
              ? []
              : [who];
        return { ok: true, data, replayed: false };
      };
      const view = createShohinTodoProvider({ config: personalConfig, call, env }).forPersonal({
        person: "alice",
      })!;
      return { writes, author: view.forAuthor({ kind: "person", id: "alice" }) };
    };
    const tick = {
      description: "- [x] a",
      previousDescription: "- [ ] a",
      tickItem: { number: 1, text: "a", done: true },
    };

    it("ticks one box, also on a personal task handed to the person, and sends no text", async () => {
      const { writes, author } = setup({ description: "- [ ] a", delegated: true });
      await author.update("theirs", tick);
      expect(writes).toEqual([
        {
          token: env.SHOHIN_ALICE,
          tool: "tick_task_item",
          args: { taskId: "theirs", number: 1, text: "a", done: true },
        },
      ]);
    });

    it("sends the text it was edited from, null when there was none", async () => {
      for (const [stored, previousDescription] of [
        ["old", "old"],
        [null, ""],
      ] as const) {
        const { writes, author } = setup({ description: stored });
        await author.update("theirs", { description: "new", previousDescription } as never);
        expect(writes.map((write) => write.args)).toEqual([
          { taskId: "theirs", description: "new", previousDescription: stored },
        ]);
      }
    });

    it("passes on why Shohin kept the text as it was", async () => {
      const { author } = setup({ description: "- [ ] a" }, "This item changed.");
      await expect(author.update("theirs", tick)).rejects.toMatchObject({
        code: "invalid-input",
        message: "This item changed.",
      });
    });
  });

  it("still loads a config with the old personalAgents, and ignores it", () => {
    const config = parseTodosShohinConfig({
      baseUrl: "https://shohin.test",
      service: { email: "svc@example.test", tokenEnv: "A" },
      people: { alice: { email: "a@example.test", tokenEnv: "B", personalAgents: ["main"] } },
    });
    expect(config.people.alice).toEqual({ email: "a@example.test", tokenEnv: "B" });
  });
});
