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

  it("creates a person's task with that person's token so Shohin records them as creator", async () => {
    const tokens: string[] = [];
    const task = {
      id: "t1",
      title: "Call the plumber",
      description: null,
      status: "todo",
      priority: "medium",
      dueDate: null,
      completedAt: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      projectId: "p-default",
      assignee: null,
      createdBy: { id: "m-alice", email: "alice@example.test" },
      assigneeAgentId: null,
      tags: [],
      links: [],
    };
    const call = vi.fn(async (token: string, tool: string) => {
      tokens.push(`${tool}:${token}`);
      if (tool === "create_project") {
        return { ok: true as const, data: { id: "p-default" }, replayed: true };
      }
      return { ok: true as const, data: task, replayed: false };
    });
    const provider = createShohinTodoProvider({
      config,
      call,
      env: { SHOHIN_SVC: "shn_s", SHOHIN_ALICE: "shn_a" },
    });
    const { todo, created } = await provider.create({
      title: "Call the plumber",
      status: "todo",
      priority: "medium",
      ownerPerson: "alice",
      tags: [],
      links: [],
      createdBy: { kind: "agent", id: "main" },
    });
    expect(created).toBe(true);
    expect(tokens).toEqual(["create_project:shn_s", "create_task:shn_a"]);
    expect(todo).toMatchObject({ ownerPerson: "alice", status: "todo" });
    // The default project is the "no project" bucket.
    expect(todo.projectId).toBeUndefined();
    expect(todo.providerUrl).toBe("https://shohin.test/dashboard/tasks/t1");
  });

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
      createdBy: { id: "m-svc", email: "svc@example.test" },
      assigneeAgentId: null,
      tags: [],
      links: [],
      ...start,
    };
    const tools: Array<[string, Record<string, unknown>]> = [];
    const call = vi.fn(async (_token: string, tool: string, args: Record<string, unknown>) => {
      tools.push([tool, args]);
      if (tool === "create_project") {
        return { ok: true as const, data: { id: "p-default" }, replayed: true };
      }
      if (tool === "transition_task") {
        task.status = args.status;
      }
      if (tool === "update_task" && "assigneeId" in args) {
        task.assignee = null;
        task.assigneeAgentId = null;
      }
      return { ok: true as const, data: { ...task }, replayed: tool === "create_task" && replayed };
    });
    const provider = createShohinTodoProvider({ config, call, env: { SHOHIN_SVC: "shn_s" } });
    return { provider, tools, task };
  }

  it("keeps a person assignee when the patch clears the agent assignee", async () => {
    const { provider, tools } = fakeShohin({
      assignee: { id: "m-alice", email: "alice@example.test" },
    });
    const todo = await provider.update("t1", { assigneeAgent: null });
    expect(tools.some(([tool]) => tool === "update_task")).toBe(false);
    expect(todo?.assigneePerson).toBe("alice");
  });

  it("finishes the status walk when a create retry replays a half-finished task", async () => {
    const { provider, tools } = fakeShohin({ status: "in-progress" }, true);
    const { todo, created } = await provider.create({
      title: "x",
      status: "done",
      priority: "medium",
      ownerPerson: null,
      tags: [],
      links: [],
      createdBy: { kind: "operator" },
      idempotencyKey: "k1",
    });
    expect(created).toBe(false);
    expect(todo.status).toBe("done");
    expect(tools.filter(([tool]) => tool === "transition_task").map(([, a]) => a.status)).toEqual([
      "in-review",
      "done",
    ]);
  });

  it("leaves a replayed task alone when it has since moved past the target", async () => {
    const { provider, tools } = fakeShohin({ status: "in-review" }, true);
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
    expect(todo.status).toBe("in_review");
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
    plugin.register({
      pluginConfig: {
        baseUrl: "https://shohin.test",
        service: { email: "svc@example.test", tokenEnv: "SHOHIN_SVC" },
      },
      registerTodoProvider,
    } as never);
    expect(registerTodoProvider).toHaveBeenCalledTimes(1);
    expect(registerTodoProvider.mock.calls[0]?.[0]).toMatchObject({ id: "todos-shohin" });
  });
});
