import fs from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { TodoError } from "wednesdayai/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseTodosShohinConfig } from "./config.ts";
import { createShowWorkTool } from "./show-work.ts";
import { MAX_WORK_FILE_BYTES } from "./work-file.ts";

const KEY = "secret-upload-key";
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("picture"),
]);

const config = parseTodosShohinConfig({
  baseUrl: "https://shohin.test",
  service: { email: "svc@example.test", tokenEnv: "SVC" },
  agents: { main: { email: "monday@ai.shohin.invalid", tokenEnv: "MAIN" } },
});

let base: string;
let workspace: string;
let stateDir: string;
let received: Array<{ headers: IncomingHttpHeaders; body: Buffer }>;
let status: number;
let location: string | undefined;
let server: ReturnType<typeof createServer>;
let url: string;

beforeEach(async () => {
  // Not under the gateway's own temp folder, which agents may send from.
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "show-work-")));
  workspace = path.join(base, "workspace");
  stateDir = path.join(base, "state");
  await fs.mkdir(workspace);
  await fs.mkdir(path.join(stateDir, "media"), { recursive: true });
  await fs.writeFile(path.join(workspace, "home.png"), PNG);
  await fs.writeFile(path.join(stateDir, "media", "sent.png"), PNG);
  await fs.writeFile(path.join(base, "outside.png"), PNG);
  received = [];
  status = 201;
  location = undefined;
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ headers: request.headers, body: Buffer.concat(chunks) });
      response.writeHead(status, location ? { location } : {}).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp/files`;
});

afterEach(async () => {
  server.close();
  await fs.rm(base, { recursive: true, force: true });
});

function setup(
  options: {
    ctx?: object;
    todo?: object;
    offer?: object;
    refuses?: string;
    comments?: object[];
  } = {},
) {
  const calls: Array<[string, string, Record<string, unknown>]> = [];
  const call = vi.fn(async (token: string, tool: string, args: Record<string, unknown>) => {
    calls.push([token, tool, args]);
    if (tool === options.refuses) {
      return { ok: false as const, code: "NOT_FOUND", error: "Task not found" };
    }
    if (tool === "list_comments") {
      return { ok: true as const, data: options.comments ?? [], replayed: false };
    }
    const data = options.offer ?? { method: "POST", url, headers: { "X-Upload-Key": KEY } };
    return { ok: true as const, data, replayed: false };
  });
  const todos = {
    get: vi.fn(async () => ({ todo: { id: "t1", links: [], ...options.todo } })),
    update: vi.fn(async () => ({})),
  };
  const warn = vi.fn();
  const tool = createShowWorkTool({
    api: {
      logger: { warn },
      runtime: { todos, state: { resolveStateDir: () => stateDir } },
    } as never,
    config,
    call,
    ctx: { agentId: "main", workspaceDir: workspace, ...options.ctx } as never,
    env: { SVC: "shn_s", MAIN: "shn_m" },
  });
  const run = async (input: object) => {
    const result = await tool.execute("c1", { id: "t1", ...input } as never);
    // Whatever happens, neither the agent nor the log gets the key.
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain(KEY);
    return result.details as { ok: boolean; reason?: string; detail?: string; added?: string[] };
  };
  return { run, calls, todos, warn };
}

const shared = (decision = "allowed") => ({ mode: "multi", policy: { decision } });

describe("todos_show_work", () => {
  it("sends a file's own bytes with the key, as the agent's member", async () => {
    const { run, calls } = setup();
    expect(await run({ file: "home.png", fileName: "Home page.png" })).toEqual({
      ok: true,
      added: ["file"],
    });
    expect(calls).toEqual([["shn_m", "add_task_file", { taskId: "t1", name: "Home page.png" }]]);
    expect(received).toHaveLength(1);
    expect(received[0]?.body.equals(PNG)).toBe(true);
    expect(received[0]?.headers["x-upload-key"]).toBe(KEY);
    expect(received[0]?.headers.authorization).toBeUndefined();
  });

  it("adds a link to those the task has, once", async () => {
    const old = { kind: "todo", ref: "t0" };
    const { run, todos } = setup({ todo: { links: [old] } });
    const link = "https://example.test/result";
    expect(await run({ link, linkLabel: "Result" })).toEqual({ ok: true, added: ["link"] });
    expect(todos.update).toHaveBeenCalledWith({ kind: "agent", agentId: "main" }, "t1", {
      links: [old, { kind: "url", ref: link, url: link, label: "Result" }],
    });
    const again = setup({ todo: { links: [{ kind: "url", ref: link, url: link }] } });
    expect(await again.run({ link })).toMatchObject({ ok: true });
    expect(again.todos.update).not.toHaveBeenCalled();
  });

  it("keeps a link that was added while the file was being sent", async () => {
    const { run, todos } = setup();
    const other = { kind: "url", ref: "b", url: "https://example.test/b" };
    todos.get
      .mockResolvedValueOnce({ todo: { id: "t1", links: [] } })
      .mockResolvedValueOnce({ todo: { id: "t1", links: [other] } } as never);
    await run({ file: "home.png", link: "https://example.test/a" });
    expect(todos.update).toHaveBeenCalledWith(expect.anything(), "t1", {
      links: [other, expect.objectContaining({ url: "https://example.test/a" })],
    });
  });

  it("comments as the agent's member, or by name through the service member", async () => {
    const own = setup();
    await own.run({ comment: "Done. Open the page to check." });
    expect(own.calls).toEqual([
      ["shn_m", "list_comments", { taskId: "t1" }],
      ["shn_m", "add_comment", { taskId: "t1", body: "Done. Open the page to check." }],
    ]);
    const other = setup({ ctx: { agentId: "research" } });
    await other.run({ comment: "Done." });
    expect(other.calls).toEqual([
      ["shn_s", "list_comments", { taskId: "t1" }],
      ["shn_s", "add_comment", { taskId: "t1", body: "Done.", authorAgentId: "research" }],
    ]);
  });

  it("doesn't repeat its own last comment, unless the work came back since", async () => {
    const by = (email: string, body: string, more = {}) => ({
      body,
      author: { email },
      authorAgentId: null,
      ...more,
    });
    const monday = "monday@ai.shohin.invalid";
    const mine = by(monday, "Done.");
    const adds = async (comments: object[], ctx = {}) => {
      const { run, calls } = setup({ comments, ctx });
      expect(await run({ comment: "Done." })).toEqual({ ok: true, added: ["comment"] });
      return calls.some(([, tool]) => tool === "add_comment");
    };
    expect(await adds([mine])).toBe(false);
    expect(await adds([mine, by("alice@example.test", "Thanks")])).toBe(false);
    expect(await adds([mine, by("alice@example.test", "Fix it", { sendsBack: true })])).toBe(true);
    expect(await adds([mine, by(monday, "Changed the title.")])).toBe(true);
    expect(await adds([by("alice@example.test", "Done.")])).toBe(true);
    // Agents without their own member share one, and are told apart by name.
    const named = by("svc@example.test", "Done.", { authorAgentId: "research" });
    expect(await adds([named], { agentId: "research" })).toBe(false);
    expect(await adds([named], { agentId: "writer" })).toBe(true);
  });

  it("adds nothing to a task the agent can't see, or to a personal one", async () => {
    const unseen = setup();
    unseen.todos.get.mockRejectedValue(new TodoError("not-found", "Todo not found."));
    expect(await unseen.run({ file: "home.png", comment: "x" })).toEqual({
      ok: false,
      reason: "not-found",
    });
    const personal = setup({ todo: { personal: true } });
    expect(await personal.run({ file: "home.png", link: "https://a.test", comment: "x" })).toEqual({
      ok: false,
      reason: "unsupported",
      detail: expect.stringContaining("personal"),
    });
    expect([...unseen.calls, ...personal.calls]).toEqual([]);
    expect(received).toEqual([]);
  });

  it("asks for the private view only in a direct chat with the person", async () => {
    const { run, todos } = setup({
      ctx: { runtimeIdentity: { agentId: "main", canonicalIdentity: "alice", peerKind: "direct" } },
    });
    await run({ comment: "x" });
    expect(todos.get).toHaveBeenCalledWith(
      { kind: "agent", agentId: "main", person: "alice", private: true },
      "t1",
    );
  });

  describe("which files may be sent", () => {
    async function refused(ctx: object, file: string) {
      const { run, calls } = setup({ ctx });
      const result = await run({ file });
      expect(result.ok).toBe(false);
      expect(calls).toEqual([]);
      expect(received).toEqual([]);
      return result.detail;
    }
    const chatFile = () => path.join(stateDir, "media", "sent.png");

    it("takes a file somebody sent in a chat", async () => {
      expect(await setup().run({ file: chatFile() })).toMatchObject({ ok: true });
    });

    it("answers the same for a file outside, a link to one and a missing one", async () => {
      await fs.symlink(path.join(base, "outside.png"), path.join(workspace, "link.png"));
      const outside = await refused({}, "../outside.png");
      expect(await refused({}, "link.png")).toBe(outside);
      expect(await refused({}, "nothing.png")).toBe(outside);
      expect(await refused({}, path.join(base, "nothing.png"))).toBe(outside);
    });

    it("refuses a file whose folder is swapped for a link after the check", async () => {
      const out = path.join(workspace, "out");
      const elsewhere = path.join(base, "elsewhere");
      for (const folder of [out, elsewhere]) {
        await fs.mkdir(folder);
        await fs.writeFile(path.join(folder, "a.png"), PNG);
      }
      // Core's check is the last step before the open.
      const mayOpenFile = async () => {
        await fs.rename(out, path.join(workspace, "moved"));
        await fs.symlink(elsewhere, out);
        return true;
      };
      await refused({ mayOpenFile }, "out/a.png");
    });

    it("refuses what isn't a PDF or picture, whatever its name", async () => {
      await fs.writeFile(path.join(workspace, "notes.png"), "TOKEN=abc");
      expect(await refused({}, "notes.png")).toMatch(/Only PDF/);
      await fs.writeFile(path.join(workspace, "empty.png"), "");
      expect(await refused({}, "empty.png")).toMatch(/empty/);
      await fs.mkdir(path.join(workspace, "folder"));
      expect(await refused({}, "folder")).toMatch(/not a file/);
    });

    it("refuses a file over 10 MB", async () => {
      await fs.writeFile(path.join(workspace, "big.png"), PNG);
      await fs.truncate(path.join(workspace, "big.png"), MAX_WORK_FILE_BYTES + 1);
      expect(await refused({}, "big.png")).toMatch(/10 MB/);
    });

    it("lets a shared agent send chat files only when core says they are its reader's", async () => {
      await refused({ workspaceLane: shared() }, chatFile());
      await refused({ workspaceLane: shared(), mayOpenFile: async () => false }, chatFile());
      const allowed = setup({ ctx: { workspaceLane: shared(), mayOpenFile: async () => true } });
      expect(await allowed.run({ file: chatFile() })).toMatchObject({ ok: true });
    });

    it("sends nothing from a sandbox or a refused lane, but still takes a comment", async () => {
      await refused({ sandboxed: true }, "home.png");
      await refused({ workspaceLane: shared("denied") }, "home.png");
      const { run } = setup({ ctx: { sandboxed: true } });
      expect(await run({ comment: "x" })).toMatchObject({ ok: true });
    });

    it("keeps to the workspace when the agent's own file tools do", async () => {
      const tools = { fs: { workspaceOnly: true } };
      await refused({ config: { tools } }, chatFile());
      await refused({ config: { agents: { list: [{ id: "Main", tools }] } } }, chatFile());
      const { run } = setup({ ctx: { config: { tools } } });
      expect(await run({ file: "home.png" })).toMatchObject({ ok: true });
    });
  });

  it("says in plain words why Shohin turned a file down", async () => {
    for (const [code, words] of [
      [401, /ran out of time/],
      [409, /as many files/],
      [503, /may not have arrived/],
    ] as const) {
      status = code;
      const { run, warn } = setup();
      expect((await run({ file: "home.png" })).detail).toMatch(words);
      expect(warn.mock.calls[0]?.[0]).toContain(String(code));
    }
    expect((await setup({ refuses: "add_task_file" }).run({ file: "home.png" })).ok).toBe(false);
  });

  it("never lets the key follow a redirect, a plain http address or an error message", async () => {
    status = 307;
    location = url;
    expect((await setup().run({ file: "home.png" })).ok).toBe(false);
    expect(received).toHaveLength(1);
    const headers = { "X-Upload-Key": KEY };
    const plain = setup({ offer: { url: "http://shohin.test/api/mcp/files", headers } });
    expect((await plain.run({ file: "home.png" })).ok).toBe(false);
    // fetch quotes a header it can't send.
    const broken = setup({ offer: { url, headers: { "X-Upload-Key": `${KEY}\n` + "\u0001" } } });
    expect((await broken.run({ file: "home.png" })).ok).toBe(false);
    expect(received).toHaveLength(1);
  });

  it("says what was added when a later part fails", async () => {
    const { run } = setup({ refuses: "add_comment" });
    expect(await run({ file: "home.png", comment: "x" })).toMatchObject({
      ok: false,
      added: ["file"],
    });
  });

  it("refuses an empty call and a link that isn't a web address", async () => {
    const { run, todos } = setup();
    expect((await run({})).reason).toBe("invalid-input");
    expect((await run({ link: "javascript:alert(1)" })).reason).toBe("invalid-input");
    expect(todos.get).not.toHaveBeenCalled();
  });
});
