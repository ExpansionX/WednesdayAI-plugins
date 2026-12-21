import { checkBaseUrl } from "./config.ts";
// One Shohin MCP tool call per HTTP request. Shohin's endpoint is stateless Streamable HTTP
// (no session, no initialize), so a bare `tools/call` works; the answer comes back as JSON or
// as one SSE `message` event.

export type ShohinOk = { ok: true; data: unknown; replayed: boolean };
export type ShohinFail = {
  ok: false;
  code: string;
  error: string;
  details?: Record<string, unknown>;
};
export type ShohinResult = ShohinOk | ShohinFail;

export type ShohinCall = (
  token: string,
  tool: string,
  args: Record<string, unknown>,
) => Promise<ShohinResult>;

/** Transport or protocol failure: Shohin unreachable, a rejected token, a malformed answer. */
export class ShohinTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShohinTransportError";
  }
}

type JsonRpcAnswer = {
  result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
  error?: { code?: number; message?: string };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): JsonRpcAnswer {
  try {
    return JSON.parse(text) as JsonRpcAnswer;
  } catch {
    // The SyntaxError message quotes the body; keep response text out of logs.
    throw new ShohinTransportError("shohin: answer is not JSON");
  }
}

function parseAnswerBody(body: string, contentType: string): JsonRpcAnswer {
  if (contentType.includes("text/event-stream")) {
    const data = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .findLast((line) => line.length > 0);
    if (data === undefined) {
      throw new ShohinTransportError("shohin: empty event stream");
    }
    return parseJson(data);
  }
  return parseJson(body);
}

/** Maps a tools/call answer onto the Shohin envelope (`{ success, data | code, error }`). */
export function toShohinResult(answer: JsonRpcAnswer): ShohinResult {
  if (answer.error) {
    throw new ShohinTransportError(`shohin: ${answer.error.message ?? "JSON-RPC error"}`);
  }
  const text = answer.result?.content?.find((item) => item.type === "text")?.text;
  if (text === undefined) {
    throw new ShohinTransportError("shohin: tool answer has no text content");
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    // Input validation failures are plain text ("Invalid arguments for tool …").
    if (answer.result?.isError) {
      return { ok: false, code: "INVALID_ARGUMENTS", error: text };
    }
    throw new ShohinTransportError("shohin: tool answer is not JSON");
  }
  if (!isRecord(envelope) || typeof envelope.success !== "boolean") {
    throw new ShohinTransportError("shohin: tool answer is not an envelope");
  }
  if (envelope.success) {
    return { ok: true, data: envelope.data, replayed: envelope.replayed === true };
  }
  return {
    ok: false,
    code: typeof envelope.code === "string" ? envelope.code : "ERROR",
    error: typeof envelope.error === "string" ? envelope.error : "Shohin error",
    ...(isRecord(envelope.details) ? { details: envelope.details } : {}),
  };
}

export function createShohinCall(params: {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): ShohinCall {
  checkBaseUrl(params.baseUrl);
  const endpoint = `${params.baseUrl.replace(/\/+$/, "")}/api/mcp`;
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? 15_000;
  let nextId = 1;
  return async (token, tool, args) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.text();
    if (!response.ok) {
      // Never echo the body: a 401 page can quote the request.
      throw new ShohinTransportError(`shohin: ${tool} answered HTTP ${response.status}`);
    }
    return toShohinResult(parseAnswerBody(body, response.headers.get("content-type") ?? ""));
  };
}
