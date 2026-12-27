import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// A pretend Shohin for the tests: the calls for started tasks as Shohin's contract (draft 3)
// describes them, over real HTTP. Only made-up tasks and files.

export type FakeFile = { id: string; name: string; type: string; body: Buffer; sha256?: string };

export type FakeStart = {
  startId: string;
  taskId: string;
  ownerMemberId: string;
  reason: string;
  contentVersion: string;
  previousStartId?: string;
  task: Record<string, unknown>;
  files: FakeFile[];
  history: unknown[];
  lastReport: unknown;
  ownerFeedback: unknown;
  webApproval?: {
    approvalId: string;
    approvedAt: string;
    questions: { id: string; text: string }[];
  };
  status: "ready" | "running" | "waiting" | "finished" | "stopped" | "failed" | "expired";
  runKey?: string;
  claimId?: string;
};

type Call = { method: string; path: string; body: Record<string, unknown>; runKey?: string };

export type FakeShohin = Awaited<ReturnType<typeof startFakeShohin>>;

export async function startFakeShohin(token = "shn_monday") {
  const starts = new Map<string, FakeStart>();
  const tokens = new Set<string>();
  const calls: Call[] = [];
  /** Answers to give instead of the real one, by call name; used once each. */
  const instead: Array<{
    call: string;
    /** Does the work first, so only the answer is lost. */
    after?: boolean;
    status?: number;
    body?: unknown;
    drop?: boolean;
    headers?: Record<string, string>;
  }> = [];
  let down = false;

  function answer(start: FakeStart, call: string, body: Record<string, unknown>) {
    if (call === "claim") {
      if (start.status === "running" && start.claimId !== body.claimId) {
        return { status: 409, body: { error: "claimed", code: "START_ALREADY_CLAIMED" } };
      }
      if (start.status !== "running" && start.status !== "ready") {
        return {
          status: 409,
          body: { error: "over", code: `START_${start.status.toUpperCase()}` },
        };
      }
      if (body.contentVersion !== start.contentVersion) {
        return { status: 409, body: { error: "edited", code: "START_EDITED" } };
      }
      start.status = "running";
      start.claimId = String(body.claimId);
      start.runKey ??= randomUUID();
      return {
        status: 200,
        body: {
          runKey: start.runKey,
          reason: start.reason,
          previousStartId: start.previousStartId ?? null,
          task: start.task,
          files: start.files.map((file) => ({
            id: file.id,
            name: file.name,
            type: file.type,
            size: file.body.length,
            sha256: file.sha256 ?? createHash("sha256").update(file.body).digest("hex"),
          })),
          history: start.history,
          lastReport: start.lastReport,
          ownerFeedback: start.ownerFeedback,
          webApproval: start.webApproval ?? null,
        },
      };
    }
    if (call === "check") {
      return start.status === "running"
        ? { status: 200, body: { valid: true, leaseUntil: new Date().toISOString() } }
        : { status: 200, body: { valid: false, reason: `START_${start.status.toUpperCase()}` } };
    }
    if (start.status !== "running") {
      return { status: 409, body: { error: "over", code: `START_${start.status.toUpperCase()}` } };
    }
    if (call === "notes") {
      return { status: 200, body: { noteId: body.noteId } };
    }
    const after = {
      question: "waiting",
      "web-questions": "waiting",
      report: "finished",
      fail: "failed",
    };
    const next = after[call as keyof typeof after] as FakeStart["status"] | undefined;
    if (!next) {
      return { status: 404, body: { error: "no such call", code: "NOT_FOUND" } };
    }
    start.status = next;
    return { status: 200, body: { status: next } };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const path = request.url ?? "";
    const runKey = request.headers["x-run-key"];
    const reply = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(value));
    };
    if (down) {
      request.socket.destroy();
      return;
    }
    calls.push({
      method: request.method ?? "",
      path,
      body,
      ...(typeof runKey === "string" ? { runKey } : {}),
    });
    tokens.add(request.headers.authorization ?? "");
    if (request.headers.authorization !== `Bearer ${token}`) {
      reply(401, { error: "no", code: "UNAUTHORIZED" });
      return;
    }
    const [startId, call = "list", fileId] = path
      .replace("/api/mcp/starts", "")
      .split("/")
      .slice(1);
    const at = instead.findIndex((entry) => entry.call === call);
    const replaced = at >= 0 ? instead.splice(at, 1)[0] : undefined;
    const lose = () => {
      if (replaced?.drop) {
        request.socket.destroy();
      } else {
        reply(replaced?.status ?? 500, replaced?.body ?? {}, replaced?.headers);
      }
    };
    if (replaced && !replaced.after) {
      lose();
      return;
    }
    if (!startId) {
      reply(200, {
        starts: [...starts.values()]
          .filter((start) => start.status === "ready")
          .map(({ startId: id, taskId, ownerMemberId, reason, contentVersion }) => ({
            startId: id,
            taskId,
            ownerMemberId,
            reason,
            contentVersion,
            createdAt: new Date().toISOString(),
            expiresAt: new Date().toISOString(),
          })),
      });
      return;
    }
    const start = starts.get(startId);
    if (!start || (call !== "claim" && runKey !== start.runKey)) {
      reply(404, { error: "not found", code: "NOT_FOUND" });
      return;
    }
    if (call === "files") {
      const file = start.files.find((candidate) => candidate.id === fileId);
      if (!file) {
        reply(404, { error: "not found", code: "NOT_FOUND" });
        return;
      }
      response.writeHead(200, { "content-type": file.type, "content-length": file.body.length });
      response.end(file.body);
      return;
    }
    const result = answer(start, call, body);
    if (replaced) {
      lose();
      return;
    }
    reply(result.status, result.body);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.destroy());
  });
  await new Promise<void>((ready) => {
    server.listen(0, "127.0.0.1", ready);
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    starts,
    calls,
    instead,
    setDown(value: boolean) {
      down = value;
      if (value) {
        server.closeAllConnections();
      }
    },
    add(start: Partial<FakeStart> = {}): FakeStart {
      const added: FakeStart = {
        startId: `start-${starts.size + 1}`,
        taskId: "task-1",
        ownerMemberId: "member-alice",
        reason: "started",
        contentVersion: "v1",
        task: { title: "Compare two made-up policies", description: "Which one suits me?" },
        files: [],
        history: [],
        lastReport: null,
        ownerFeedback: null,
        status: "ready",
        ...start,
      };
      starts.set(added.startId, added);
      return added;
    },
    /** The bodies sent to one call, in order. */
    sent: (call: string) =>
      calls.filter((entry) => entry.path.endsWith(`/${call}`)).map((entry) => entry.body),
    /** Every token that was used, the refused ones too. */
    tokens,
    lists: () =>
      calls.filter((entry) => entry.path === "/api/mcp/starts").map((entry) => entry.body),
    async close() {
      server.closeAllConnections();
      await new Promise((done) => {
        server.close(done);
      });
    },
  };
}
