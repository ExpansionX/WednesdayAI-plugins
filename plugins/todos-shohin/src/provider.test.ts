import { describe, expect, it, vi } from "vitest";
import plugin from "../index.ts";
import { parseTodosShohinConfig, readToken } from "./config.ts";
import { createShohinTodoProvider } from "./provider.ts";
import { createShohinCall, ShohinTransportError, toShohinResult } from "./shohin-client.ts";
import { transitionPath } from "./status.ts";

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
  function fakeShohin(start: Record<string, unknown>, replayed = false) {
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
          return ok({ tasks: [{ ...task }], nextCursor: null });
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
      if (tool === "transition_task") {
        task.status = args.status;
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
    const provider = createShohinTodoProvider({ config: withAgent, call, env: TOKENS });
    return { provider, tools, writes, task };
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
    // The default project is the "no project" bucket.
    expect(todo.projectId).toBeUndefined();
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
      const { todo } = await provider.create({ ...record, ownerPerson: "alice", createdBy });
      expect(writes).toEqual(["create_task:shn_s"]);
      expect(tools.find(([tool]) => tool === "create_task")?.[1].requestedById).toBe("m-alice");
      expect(todo.ownerPerson).toBe("alice");
    }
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
});

describe("todos-shohin plugin", () => {
  it("registers one todos provider from plugin config", () => {
    const registerTodoProvider = vi.fn();
    const registerCli = vi.fn();
    plugin.register({
      pluginConfig: {
        baseUrl: "https://shohin.test",
        service: { email: "svc@example.test", tokenEnv: "SHOHIN_SVC" },
      },
      registerTodoProvider,
      registerCli,
    } as never);
    expect(registerTodoProvider).toHaveBeenCalledTimes(1);
    expect(registerTodoProvider.mock.calls[0]?.[0]).toMatchObject({ id: "todos-shohin" });
    expect(registerCli.mock.calls[0]?.[1]).toEqual({ commands: ["shohin-token"] });
  });
});
