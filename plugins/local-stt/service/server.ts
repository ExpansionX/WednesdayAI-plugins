import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { Readable } from "node:stream";
import { WebSocketServer } from "ws";
import { decodeAudio, UnsupportedAudioError } from "./audio.ts";
import type { Engine, Vad } from "./engine.ts";
import { realtimeParams, RealtimeStream } from "./realtime.ts";

/** OpenAI's own upload limit; a dictation take is far smaller. */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export type ServiceState =
  | { status: "loading" }
  | { status: "ready"; engine: Engine; vad: Vad }
  | { status: "failed"; error: string };

export type ServerOptions = {
  token: string;
  modelId: string;
  state: () => ServiceState;
  log: (line: string) => void;
};

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
  });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  send(res, status, { error: { message } });
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Terms to spell exactly, one `vocabulary` form field each (not OpenAI's free-text `prompt`). */
export function vocabularyFromForm(form: FormData): string[] {
  return form
    .getAll("vocabulary")
    .filter((term): term is string => typeof term === "string")
    .map((term) => term.trim())
    .filter(Boolean)
    .slice(0, 200);
}

async function transcription(
  req: IncomingMessage,
  res: ServerResponse,
  engine: Engine,
): Promise<void> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_UPLOAD_BYTES) {
    sendError(res, 413, "Audio is larger than 25 MB");
    return;
  }
  const request = new Request("http://local/", {
    method: "POST",
    headers: req.headers as Record<string, string>,
    body: Readable.toWeb(req) as ReadableStream,
    duplex: "half",
  } as RequestInit);
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    sendError(res, 400, "Expected multipart/form-data with a file field");
    return;
  }
  const file = form.get("file");
  if (!(file instanceof Blob)) {
    sendError(res, 400, "Missing file field");
    return;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    sendError(res, 413, "Audio is larger than 25 MB");
    return;
  }
  const language = form.get("language");
  let pcm;
  try {
    pcm = await decodeAudio(new Uint8Array(await file.arrayBuffer()), engine.sampleRate);
  } catch (err) {
    if (err instanceof UnsupportedAudioError) {
      sendError(res, 415, err.message);
      return;
    }
    throw err;
  }
  const text = await engine.transcribe({
    samples: pcm.samples,
    ...(typeof language === "string" && language.trim() ? { language: language.trim() } : {}),
    vocabulary: vocabularyFromForm(form),
  });
  if (form.get("response_format") === "text") {
    send(res, 200, text);
    return;
  }
  send(res, 200, { text });
}

function refuseUpgrade(socket: Duplex, status: number, message: string): void {
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createSttServer(opts: ServerOptions): Server {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const state = opts.state();
    if (req.method === "GET" && path === "/healthz") {
      const ok = state.status === "ready";
      send(res, ok ? 200 : 503, {
        status: state.status,
        model: opts.modelId,
        ...(state.status === "ready" ? { backend: state.engine.backend } : {}),
      });
      return;
    }
    if (!authorized(req, opts.token)) {
      sendError(res, 401, "Missing or wrong bearer token");
      return;
    }
    if (req.method === "POST" && path === "/v1/audio/transcriptions") {
      if (state.status !== "ready") {
        sendError(
          res,
          503,
          state.status === "failed" ? state.error : "The speech model is still loading",
        );
        return;
      }
      const started = Date.now();
      transcription(req, res, state.engine).then(
        () => opts.log(`transcribed in ${Date.now() - started} ms`),
        (err: unknown) => {
          opts.log(`transcription failed: ${String(err)}`);
          if (!res.headersSent) {
            sendError(res, 500, "Transcription failed");
          }
        },
      );
      return;
    }
    sendError(res, 404, "Not found");
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://local");
    if (url.pathname !== "/v1/realtime") {
      refuseUpgrade(socket, 404, "Not Found");
      return;
    }
    if (!authorized(req, opts.token)) {
      refuseUpgrade(socket, 401, "Unauthorized");
      return;
    }
    const state = opts.state();
    if (state.status !== "ready") {
      refuseUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const stream = new RealtimeStream(
        { send: (text) => ws.send(text), close: () => ws.close() },
        state.engine,
        state.vad,
        realtimeParams(url),
        opts.log,
      );
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          stream.audio(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
          return;
        }
        let message: { type?: unknown } = {};
        try {
          message = JSON.parse(String(data)) as { type?: unknown };
        } catch {
          // Not JSON: ignored, like any unknown control message.
        }
        if (message.type === "commit") {
          stream.commit();
        }
      });
      ws.on("close", () => stream.close());
      ws.on("error", () => stream.close());
    });
  });
  return server;
}
