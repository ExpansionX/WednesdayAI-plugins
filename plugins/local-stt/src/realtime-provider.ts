import { WebSocket } from "ws";
import { DEFAULT_PORT, TOKEN_ENV } from "./cli.ts";
import { DEFAULT_BASE_URL } from "./provider.ts";

// WednesdayAI-core's streaming speech-to-text seam (src/talk/realtime-transcription-provider-types.ts,
// ADR 0087/0088), spelled out because the published SDK's index does not export it yet.
export type KnownVoice = { id: string; model: string; embedding: readonly number[] };
export type VoiceSegment = {
  text: string;
  /** `other`: none of the known voices. `unsure`: too close to call. */
  match: "known" | "other" | "unsure";
  voiceId?: string;
};
type Result = { text: string; segments?: VoiceSegment[] };
export type SessionRequest = {
  providerConfig: Record<string, unknown>;
  locale?: string;
  vocabulary?: readonly string[];
  /** Ask who said what, against these voices. Results then carry `segments`. */
  voices?: readonly KnownVoice[];
  onPartial: (result: Result) => void;
  onTranscript: (result: Result) => void;
  onSpeechStart: () => void;
  onEndOfTurn: (result: Result) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
};
export type TranscriptionSession = {
  connect(): Promise<void>;
  sendAudio(audio: Buffer): void;
  close(): void;
  /** Finish the take now. Core waits for its onEndOfTurn; empty text means no speech. */
  commit(): void;
};
export type LocalRealtimeProvider = {
  id: string;
  label: string;
  defaultModel: string;
  isConfigured: (ctx: { providerConfig: Record<string, unknown> }) => boolean;
  createSession: (req: SessionRequest) => TranscriptionSession;
  /** Makes the numbers one person's voice is known by, from a recording of them reading aloud. */
  enrolVoice: (req: EnrolRequest) => Promise<EnrolledVoice>;
};
export type EnrolRequest = {
  providerConfig: Record<string, unknown>;
  audio: { buffer: Buffer; fileName: string; mime?: string };
};
export type EnrolledVoice = { model: string; embedding: number[]; speechSeconds: number };
/** `too_short` and `more_than_one_voice` are for the reader to fix; anything else is a fault. */
export class VoiceEnrolRefusedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export const DEFAULT_REALTIME_URL = `ws://127.0.0.1:${DEFAULT_PORT}/v1/realtime`;
// Dictate's last phrase decodes after stop; give it time, but never hang the take.
const FINAL_TEXT_TIMEOUT_MS = 10_000;

// Reading for a minute, plus a first download of the 29 MB voice model.
const ENROL_TIMEOUT_MS = 120_000;

function isSecretRef(value: unknown): boolean {
  return typeof value === "object" && value !== null && "source" in value && "id" in value;
}

function bearerToken(providerConfig: Record<string, unknown>, env: NodeJS.ProcessEnv): string {
  const { apiKey } = providerConfig;
  if (typeof apiKey === "string" && apiKey.trim()) {
    return apiKey.trim();
  }
  if (isSecretRef(apiKey)) {
    throw new Error("local-stt: apiKey is an unresolved secret reference; refusing to connect");
  }
  const fromEnv = env[TOKEN_ENV]?.trim();
  if (!fromEnv) {
    throw new Error(`local-stt: no token (set ${TOKEN_ENV} or talk.providers.local-stt.apiKey)`);
  }
  return fromEnv;
}

async function enrolVoice(req: EnrolRequest, env: NodeJS.ProcessEnv): Promise<EnrolledVoice> {
  const token = bearerToken(req.providerConfig, env);
  const { baseUrl } = req.providerConfig;
  const base = typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : DEFAULT_BASE_URL;
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(req.audio.buffer)], {
      type: req.audio.mime ?? "application/octet-stream",
    }),
    req.audio.fileName,
  );
  const res = await fetch(`${base.replace(/\/+$/, "")}/voices`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
    signal: AbortSignal.timeout(ENROL_TIMEOUT_MS),
  });
  if (res.ok) {
    return (await res.json()) as EnrolledVoice;
  }
  const body = (await res.json().catch(() => null)) as {
    error?: { message?: string; code?: string };
  } | null;
  const message = body?.error?.message ?? `HTTP ${res.status}`;
  if (res.status === 422 && body?.error?.code) {
    throw new VoiceEnrolRefusedError(body.error.code, message);
  }
  // A 404 is a service from before voices: `wednesdayai stt install` restarts it on this version.
  throw new Error(`local-stt: could not save the voice (HTTP ${res.status}): ${message}`);
}

/** talk.providers.local-stt.baseUrl is the same `http://host:port/v1` as the batch provider's. */
export function realtimeUrl(
  req: Pick<SessionRequest, "providerConfig" | "locale" | "vocabulary">,
): string {
  const base = req.providerConfig.baseUrl;
  const url = new URL(
    typeof base === "string" && base.trim()
      ? `${base.trim().replace(/\/+$/, "").replace(/^http/, "ws")}/realtime`
      : DEFAULT_REALTIME_URL,
  );
  const { commitStrategy, endOfTurnSilenceMs } = req.providerConfig;
  url.searchParams.set("mode", commitStrategy === "vad" ? "vad" : "manual");
  if (typeof endOfTurnSilenceMs === "number") {
    url.searchParams.set("silence_ms", String(endOfTurnSilenceMs));
  }
  const language = req.locale?.split("-")[0]?.toLowerCase();
  if (language) {
    url.searchParams.set("language", language);
  }
  const vocabulary = new Set<string>();
  for (const term of req.vocabulary ?? []) {
    const trimmed = term.trim();
    if (trimmed && !vocabulary.has(trimmed)) {
      vocabulary.add(trimmed);
      url.searchParams.append("vocabulary", trimmed);
      if (vocabulary.size === 200) {
        break;
      }
    }
  }
  return url.toString();
}

export class LocalRealtimeSession implements TranscriptionSession {
  private ws: WebSocket | undefined;
  private open = false;
  private closing = false;
  private finished = false;

  private readonly req: SessionRequest;
  private readonly env: NodeJS.ProcessEnv;

  constructor(req: SessionRequest, env: NodeJS.ProcessEnv = process.env) {
    this.req = req;
    this.env = env;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let token: string;
      try {
        token = bearerToken(this.req.providerConfig, this.env);
      } catch (err) {
        reject(err as Error);
        return;
      }
      const ws = new WebSocket(realtimeUrl(this.req), {
        headers: { authorization: `Bearer ${token}` },
      });
      this.ws = ws;
      ws.on("open", () => {
        this.open = true;
        if (this.req.voices) {
          ws.send(JSON.stringify({ type: "voices", voices: this.req.voices }));
        }
        resolve();
      });
      ws.on("unexpected-response", (_req, res) => {
        reject(new Error(`local-stt: the service refused the stream (HTTP ${res.statusCode})`));
        ws.terminate();
      });
      ws.on("error", (err) => {
        if (!this.open) {
          reject(err);
          return;
        }
        this.req.onError?.(err);
      });
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          this.handle(String(data));
        }
      });
      ws.on("close", () => {
        if (this.open) {
          this.finish(!this.closing);
        }
      });
    });
  }

  sendAudio(audio: Buffer): void {
    if (this.open && !this.closing && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(audio);
    }
  }

  close(): void {
    if (this.closing) {
      return;
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.closing = true;
      ws?.terminate();
      this.finish(false);
      return;
    }
    if (this.req.providerConfig.commitStrategy === "vad") {
      this.closing = true;
      ws.close();
      return;
    }
    this.commit();
  }

  commit(): void {
    if (this.closing) {
      return;
    }
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) {
      throw new Error("local-stt: not connected to the speech service");
    }
    // The service sends the final text, then closes the socket.
    this.closing = true;
    ws.send(JSON.stringify({ type: "commit" }));
    setTimeout(() => ws.terminate(), FINAL_TEXT_TIMEOUT_MS).unref();
  }

  private handle(raw: string): void {
    let message: { type?: unknown; text?: unknown; message?: unknown; segments?: unknown };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    const text = typeof message.text === "string" ? message.text : "";
    const result: Result = {
      text,
      ...(Array.isArray(message.segments) ? { segments: message.segments as VoiceSegment[] } : {}),
    };
    switch (message.type) {
      case "speech_start":
        this.req.onSpeechStart();
        break;
      case "partial":
        this.req.onPartial({ text });
        break;
      case "transcript":
        this.req.onTranscript(result);
        break;
      case "end_of_turn":
        this.req.onEndOfTurn(result);
        break;
      case "error":
        this.req.onError?.(
          new Error(`local-stt: ${String(message.message ?? "transcription failed")}`),
        );
        break;
    }
  }

  private finish(lost: boolean): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    if (lost) {
      this.req.onError?.(new Error("local-stt: the speech service closed the stream"));
    }
    this.req.onClose?.();
  }
}

export function createLocalRealtimeProvider(
  env: NodeJS.ProcessEnv = process.env,
): LocalRealtimeProvider {
  return {
    id: "local-stt",
    label: "Local speech-to-text (Parakeet)",
    defaultModel: "parakeet-tdt-0.6b-v3",
    isConfigured: ({ providerConfig }) => {
      const apiKey = providerConfig.apiKey;
      return (
        (typeof apiKey === "string" && apiKey.trim().length > 0) ||
        isSecretRef(apiKey) ||
        Boolean(env[TOKEN_ENV]?.trim())
      );
    },
    createSession: (req) => new LocalRealtimeSession(req, env),
    enrolVoice: (req) => enrolVoice(req, env),
  };
}
