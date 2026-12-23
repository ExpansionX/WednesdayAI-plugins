import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type SpeechModel = {
  id: string;
  label: string;
  url: string;
  file: string;
  sizeBytes: number;
  sha256: string;
};

// handy-computer's GGUF conversions for transcribe-cpp 0.4.x, pinned by revision and hash (as Orca pins them).
function huggingFace(
  id: string,
  label: string,
  repository: string,
  revision: string,
  file: string,
  sizeBytes: number,
  sha256: string,
): SpeechModel {
  const url = `https://huggingface.co/${repository}/resolve/${revision}/${encodeURIComponent(file)}?download=true`;
  return { id, label, url, file, sizeBytes, sha256 };
}

export const SPEECH_MODELS: readonly SpeechModel[] = [
  huggingFace(
    "parakeet-tdt-0.6b-v3",
    "Parakeet TDT v3 (25 languages)",
    "handy-computer/parakeet-tdt-0.6b-v3-gguf",
    "85ac09ea12fc4b1112fa76810059364bc6adc9de",
    "parakeet-tdt-0.6b-v3-Q8_0.gguf",
    739_508_576,
    "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
  ),
  huggingFace(
    "parakeet-tdt-0.6b-v2",
    "Parakeet TDT v2 (English)",
    "handy-computer/parakeet-tdt-0.6b-v2-gguf",
    "07cee0616125a08ef619729bb47f40ef747e4bc4",
    "parakeet-tdt-0.6b-v2-Q8_0.gguf",
    729_574_912,
    "f0d0e99cebb6d3b83f1f7069b82b5d3c2e39a54545b0da039cb4bafd9c4e5caa",
  ),
];

/** Silero VAD (MIT): finds the pauses that cut live audio into phrases. */
export const SILERO_VAD = huggingFace(
  "silero-vad-v6.2",
  "Silero VAD v6.2",
  "handy-computer/silero-vad-v6.2-gguf",
  "97bbd75179f535e4708bccdf61e9278b8b60dfc7",
  "silero-vad-v6.2-F32.gguf",
  1_241_056,
  "0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6",
);

/** WeSpeaker's CAM++, trained on VoxCeleb (CC BY 4.0): tells one voice from another. */
export const VOICE_MODEL: SpeechModel = {
  id: "wespeaker-campplus-voxceleb",
  label: "CAM++ voice model",
  // The release tag is spelled this way upstream.
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM++.onnx",
  file: "wespeaker_en_voxceleb_CAM++.onnx",
  sizeBytes: 29_281_675,
  sha256: "00eddc01af58afef93d870df1138e41711619b4b7c1c505b48106ee003daa833",
};

export const DEFAULT_MODEL_ID = "parakeet-tdt-0.6b-v3";

export function findModel(id: string): SpeechModel {
  const model = SPEECH_MODELS.find((m) => m.id === id);
  if (!model) {
    throw new Error(`Unknown model "${id}". Known: ${SPEECH_MODELS.map((m) => m.id).join(", ")}`);
  }
  return model;
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/**
 * The model's local path, downloading it first when missing. A download goes to a temp file
 * and is renamed only after its size and SHA-256 match, so a cut download never loads.
 */
export async function ensureModel(
  model: SpeechModel,
  dir: string,
  log: (line: string) => void,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const path = join(dir, model.file);
  const existing = await stat(path).catch(() => null);
  // Hashed on every start (about 2 s for Parakeet): a damaged file never reaches the native loader.
  if (existing?.size === model.sizeBytes && (await sha256Of(path)) === model.sha256) {
    return path;
  }
  if (existing) {
    log(`${path} does not match its pinned hash; downloading it again`);
  }
  await mkdir(dir, { recursive: true });
  const partial = `${path}.partial`;
  log(`downloading ${model.label} (${Math.round(model.sizeBytes / 1e6)} MB)`);
  const res = await fetchFn(model.url);
  if (!res.ok || !res.body) {
    throw new Error(`Model download failed: HTTP ${res.status}`);
  }
  try {
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(partial));
    const { size } = await stat(partial);
    if (size !== model.sizeBytes) {
      throw new Error(`Model download is ${size} bytes, expected ${model.sizeBytes}`);
    }
    const digest = await sha256Of(partial);
    if (digest !== model.sha256) {
      throw new Error(`Model download hash ${digest} does not match the pinned ${model.sha256}`);
    }
    await rename(partial, path);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
  log(`model ready at ${path}`);
  return path;
}
