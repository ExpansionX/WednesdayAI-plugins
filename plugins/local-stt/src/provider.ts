import { DEFAULT_PORT, TOKEN_ENV } from "./cli.ts";

export const PROVIDER_ID = "local-stt";
export const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULT_PORT}/v1`;
export const DEFAULT_MODEL = "parakeet-tdt-0.6b-v3";

// WednesdayAI-core's media-understanding provider contract (src/media-understanding/types.ts,
// src/plugins/media-understanding-provider-types.ts). Spelled out here because the npm
// `openclaw` dev types predate the fork's label/envVars/autoDetectOrder fields.
export type AudioRequest = {
  buffer: Buffer;
  fileName: string;
  mime?: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  model?: string;
  language?: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
};
type TranscribeAudio = (req: AudioRequest) => Promise<{ text: string; model?: string }>;

export type LocalSttProvider = {
  id: string;
  label: string;
  capabilities: "audio"[];
  envVars: string[];
  autoDetectOrder: { audio: number };
  defaultModels: { audio: string };
  transcribeAudio: TranscribeAudio;
};

/**
 * POSTs one take to the service's OpenAI-compatible endpoint. The gateway resolves the bearer
 * token like any provider key (WEDNESDAYAI_STT_TOKEN, or models.providers.local-stt.apiKey, which
 * takes a SecretRef) and the base URL from models.providers.local-stt.baseUrl.
 */
export const transcribeWithLocalService: TranscribeAudio = async (req) => {
  const baseUrl = (req.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(req.buffer)], { type: req.mime ?? "application/octet-stream" }),
    req.fileName || "audio",
  );
  form.append("model", req.model?.trim() || DEFAULT_MODEL);
  if (req.language?.trim()) {
    form.append("language", req.language.trim());
  }
  const headers = new Headers(req.headers);
  headers.set("authorization", `Bearer ${req.apiKey}`);
  const res = await (req.fetchFn ?? fetch)(`${baseUrl}/audio/transcriptions`, {
    method: "POST",
    headers,
    body: form,
    signal: AbortSignal.timeout(req.timeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`local-stt: HTTP ${res.status} from ${baseUrl}: ${detail}`);
  }
  const { text } = (await res.json()) as { text?: unknown };
  if (typeof text !== "string") {
    throw new Error("local-stt: the service returned no text");
  }
  return { text, model: req.model?.trim() || DEFAULT_MODEL };
};

export function createLocalSttProvider(): LocalSttProvider {
  return {
    id: PROVIDER_ID,
    label: "Local speech-to-text (Parakeet)",
    capabilities: ["audio"],
    envVars: [TOKEN_ENV],
    // Ahead of every cloud provider once the token is set: the point is to stay on this machine.
    autoDetectOrder: { audio: 1 },
    defaultModels: { audio: DEFAULT_MODEL },
    transcribeAudio: transcribeWithLocalService,
  };
}
