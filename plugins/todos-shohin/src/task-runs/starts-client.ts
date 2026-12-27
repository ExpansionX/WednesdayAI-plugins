import { checkBaseUrl } from "../config.ts";

// Shohin's calls for work an owner started: plain HTTPS and JSON with the agent's own token, so
// they never appear among an agent's tools. After the claim every call carries the run key.

export type StartReason =
  | "started"
  | "answered"
  | "sent-back"
  | "questions-approved"
  | "questions-declined"
  | "edited";

export type ReadyStart = {
  startId: string;
  taskId: string;
  ownerMemberId: string;
  reason: string;
  contentVersion: string | number;
};

export type TaskFile = { id: string; name: string; type: string; size: number; sha256: string };

export type WebApproval = {
  approvalId: string;
  questions: Array<{ id: string; text: string }>;
};

export type ClaimedStart = {
  runKey: string;
  reason: string;
  previousStartId?: string;
  task: Record<string, unknown>;
  files: TaskFile[];
  history: unknown[];
  lastReport: unknown;
  ownerFeedback: unknown;
  webApproval?: WebApproval;
};

export type FailPart = "read" | "research" | "write";

/** Shohin refused a call. `over` means that the start has ended or changed: stop, don't retry. */
export class StartRefusedError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: string[];
  constructor(call: string, status: number, code: string, issues: string[] = []) {
    // The body's words can quote the task, so only the code is kept in the message.
    super(`shohin: ${call} answered HTTP ${status} ${code}`);
    this.name = "StartRefusedError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
  get over(): boolean {
    return this.status === 404 || (this.code.startsWith("START_") && this.status === 409);
  }
  get retryable(): boolean {
    return this.status >= 500 || this.status === 429 || this.code === "CONFLICT";
  }
}

const ID = /^[A-Za-z0-9_-]{1,100}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function unusable(call: string): Error {
  return new Error(`shohin: the answer to ${call} is not usable`);
}

function parseStart(value: unknown): ReadyStart | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { startId, taskId, ownerMemberId, contentVersion } = value;
  if (
    typeof startId !== "string" ||
    !ID.test(startId) ||
    typeof taskId !== "string" ||
    !ID.test(taskId) ||
    typeof ownerMemberId !== "string" ||
    (typeof contentVersion !== "string" && typeof contentVersion !== "number")
  ) {
    return undefined;
  }
  return { startId, taskId, ownerMemberId, contentVersion, reason: text(value.reason) };
}

function parseFile(value: unknown): TaskFile | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !ID.test(value.id)) {
    return undefined;
  }
  return {
    id: value.id,
    name: text(value.name) || "file",
    type: text(value.type),
    size: typeof value.size === "number" ? value.size : 0,
    sha256: text(value.sha256).toLowerCase(),
  };
}

function parseApproval(value: unknown): WebApproval | undefined {
  if (!isRecord(value) || typeof value.approvalId !== "string") {
    return undefined;
  }
  const questions = list(value.questions).flatMap((entry) =>
    isRecord(entry) && typeof entry.id === "string" && text(entry.text).trim()
      ? [{ id: entry.id, text: text(entry.text) }]
      : [],
  );
  return questions.length > 0 ? { approvalId: value.approvalId, questions } : undefined;
}

export type StartsClient = ReturnType<typeof createStartsClient>;

export function createStartsClient(params: {
  baseUrl: string;
  token: () => string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}) {
  checkBaseUrl(params.baseUrl);
  const root = `${params.baseUrl.replace(/\/+$/, "")}/api/mcp/starts`;
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? 15_000;

  async function send(
    call: string,
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; runKey?: string; signal?: AbortSignal },
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(`${root}${path}`, {
      method: init.method,
      // The token and the run key must never follow a redirect to another address.
      redirect: "error",
      headers: {
        authorization: `Bearer ${params.token()}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.runKey ? { "x-run-key": init.runKey } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    if (response.ok) {
      return response;
    }
    const answer: unknown = await response.json().catch(() => undefined);
    const code = isRecord(answer) && /^[A-Z_]{1,60}$/.test(text(answer.code)) ? answer.code : "";
    const issues = isRecord(answer)
      ? list(answer.issues).map((issue) => JSON.stringify(issue))
      : [];
    throw new StartRefusedError(call, response.status, text(code) || "UNKNOWN", issues);
  }

  async function post(
    call: string,
    path: string,
    body: unknown,
    runKey?: string,
  ): Promise<Record<string, unknown>> {
    const response = await send(call, path, {
      method: "POST",
      body,
      ...(runKey ? { runKey } : {}),
    });
    const answer: unknown = await response.json().catch(() => undefined);
    if (!isRecord(answer)) {
      throw unusable(call);
    }
    return answer;
  }

  return {
    /** Also says whether we take work now; Shohin shows its Start button from that. */
    async list(input: { accepting: boolean; webAccepting: boolean; reason?: string }) {
      const answer = await post("list_starts", "", input);
      return list(answer.starts).flatMap((entry) => parseStart(entry) ?? []);
    },
    async claim(start: ReadyStart, claimId: string): Promise<ClaimedStart> {
      const answer = await post("claim_start", `/${start.startId}/claim`, {
        contentVersion: start.contentVersion,
        claimId,
      });
      if (typeof answer.runKey !== "string" || !answer.runKey || !isRecord(answer.task)) {
        throw unusable("claim_start");
      }
      const webApproval = parseApproval(answer.webApproval);
      return {
        runKey: answer.runKey,
        reason: text(answer.reason) || start.reason,
        ...(typeof answer.previousStartId === "string"
          ? { previousStartId: answer.previousStartId }
          : {}),
        task: answer.task,
        files: list(answer.files).flatMap((entry) => parseFile(entry) ?? []),
        history: list(answer.history),
        lastReport: answer.lastReport ?? null,
        ownerFeedback: answer.ownerFeedback ?? null,
        ...(webApproval ? { webApproval } : {}),
      };
    },
    /** Renews the lease. `false` means the start is over. */
    async check(startId: string, runKey: string): Promise<boolean> {
      const answer = await post("check_start", `/${startId}/check`, {}, runKey);
      return answer.valid === true;
    },
    note: (startId: string, runKey: string, noteId: string, body: string) =>
      post("add_start_note", `/${startId}/notes`, { noteId, body }, runKey),
    question: (startId: string, runKey: string, body: OwnerQuestion) =>
      post("ask_owner", `/${startId}/question`, body, runKey),
    webQuestions: (startId: string, runKey: string, questions: string[]) =>
      post("ask_to_search", `/${startId}/web-questions`, { questions }, runKey),
    report: (startId: string, runKey: string, report: unknown) =>
      post("save_report", `/${startId}/report`, { report }, runKey),
    fail: (startId: string, runKey: string, part: FailPart, message: string) =>
      post("fail_start", `/${startId}/fail`, { part, message }, runKey),
    async file(
      startId: string,
      runKey: string,
      fileId: string,
      maxBytes: number,
      signal?: AbortSignal,
    ): Promise<Buffer> {
      const response = await send("open a file", `/${startId}/files/${fileId}`, {
        method: "GET",
        runKey,
        ...(signal ? { signal } : {}),
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > maxBytes) {
          throw new Error("shohin: the file is larger than allowed");
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
  };
}

export type OwnerQuestion = {
  question: string;
  options?: Array<{ label: string; detail?: string }>;
};
