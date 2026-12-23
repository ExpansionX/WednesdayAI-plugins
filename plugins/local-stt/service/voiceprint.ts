import { createRequire } from "node:module";
import type { Vad } from "./engine.ts";
import { PauseSegmenter } from "./segmenter.ts";

/** Turns speech into a list of numbers that are close for one person and far apart for two. */
export type VoicePrint = {
  /** Embeddings of different models can't be compared. */
  readonly model: string;
  readonly dimension: number;
  /** A unit-length embedding of 16 kHz mono speech. */
  embed(samples: Float32Array): number[];
};

export type KnownVoice = { id: string; model: string; embedding: readonly number[] };

/** `other`: none of the known voices. `unsure`: too close to call, or nothing to compare with. */
export type VoiceMatch =
  | { match: "known"; voiceId: string }
  | { match: "other" }
  | { match: "unsure" };

// Cosine similarity, measured with CAM++ on 60 speakers of Google's Speech Commands (12 words
// enrolled). One word: the right person scores under OTHER 9% of the time, a wrong one over KNOWN
// 1%. Four words: 2% and 3%.
const KNOWN_SIMILARITY = 0.35;
const OTHER_SIMILARITY = 0.25;
// Two known voices this close to each other on a line can't be told apart on it.
const MARGIN = 0.05;

const MIN_ENROL_SECONDS = 15;
// Shorter phrases score too low to say whose they are.
const MIN_COMPARED_SECONDS = 1;

function similarity(a: readonly number[], b: readonly number[]): number {
  return a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
}

function normalize(vector: readonly number[]): number[] {
  const length = Math.hypot(...vector);
  if (!(length > 0)) {
    throw new Error("The speaker model returned an empty embedding");
  }
  return vector.map((value) => value / length);
}

export function matchVoice(
  embedding: readonly number[],
  voices: readonly KnownVoice[],
): VoiceMatch {
  const [best, second] = voices
    .map((voice) => ({ id: voice.id, score: similarity(embedding, voice.embedding) }))
    .sort((a, b) => b.score - a.score);
  if (!best) {
    return { match: "unsure" };
  }
  if (best.score < OTHER_SIMILARITY) {
    return { match: "other" };
  }
  if (best.score < KNOWN_SIMILARITY || (second && best.score - second.score < MARGIN)) {
    return { match: "unsure" };
  }
  return { match: "known", voiceId: best.id };
}

export type VoiceEnrolErrorCode = "too_short" | "more_than_one_voice";

export class VoiceEnrolError extends Error {
  readonly code: VoiceEnrolErrorCode;

  constructor(code: VoiceEnrolErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type EnrolledVoice = { model: string; embedding: number[]; speechSeconds: number };

/** One person reading aloud, as 16 kHz mono audio, made into the numbers their voice is known by. */
export async function enrolVoice(
  audio: readonly Float32Array[],
  vad: Vad,
  print: VoicePrint,
): Promise<EnrolledVoice> {
  const sampleRate = 16_000;
  const segmenter = new PauseSegmenter({
    sampleRate,
    frameSamples: vad.frameSamples,
    pauseMs: 500,
  });
  const stream = vad.open();
  const phrases: { seconds: number; embedding: number[] }[] = [];
  const collect = (probs: number[], last: boolean) => {
    for (const event of [...segmenter.score(probs), ...(last ? segmenter.flush() : [])]) {
      if (event.kind === "phrase" && event.samples.length > 0) {
        phrases.push({
          seconds: event.samples.length / sampleRate,
          embedding: print.embed(event.samples),
        });
      }
    }
  };
  try {
    for (const samples of audio) {
      segmenter.push(samples);
      collect((await stream.streamFeed(samples)).probs, false);
    }
    collect((await stream.streamFlush()).probs, true);
  } finally {
    stream.dispose();
  }
  const speechSeconds = phrases.reduce((sum, phrase) => sum + phrase.seconds, 0);
  if (speechSeconds < MIN_ENROL_SECONDS) {
    throw new VoiceEnrolError(
      "too_short",
      `Heard ${Math.round(speechSeconds)} seconds of speech; ${MIN_ENROL_SECONDS} are needed`,
    );
  }
  const embedding = normalize(
    phrases.reduce<number[]>(
      (sum, phrase) => sum.map((value, i) => value + phrase.seconds * (phrase.embedding[i] ?? 0)),
      Array.from({ length: print.dimension }, () => 0),
    ),
  );
  const stranger = phrases.some(
    (phrase) =>
      phrase.seconds >= MIN_COMPARED_SECONDS &&
      similarity(phrase.embedding, embedding) < OTHER_SIMILARITY,
  );
  if (stranger) {
    throw new VoiceEnrolError("more_than_one_voice", "Heard more than one voice");
  }
  return { model: print.model, embedding, speechSeconds };
}

type Extractor = {
  dim: number;
  createStream(): {
    acceptWaveform(audio: { samples: Float32Array; sampleRate: number }): void;
    inputFinished(): void;
  };
  compute(stream: unknown): Float32Array;
};

/** CAM++ through ONNX Runtime on one CPU thread: about 15 ms per second of speech. */
export function loadVoicePrint(modelPath: string, modelId: string): VoicePrint {
  // CommonJS with a native addon, loaded only when voices are used.
  const { SpeakerEmbeddingExtractor } = createRequire(import.meta.url)("sherpa-onnx-node") as {
    SpeakerEmbeddingExtractor: new (config: Record<string, unknown>) => Extractor;
  };
  const extractor = new SpeakerEmbeddingExtractor({
    model: modelPath,
    numThreads: 1,
    debug: 0,
    provider: "cpu",
  });
  return {
    model: modelId,
    dimension: extractor.dim,
    embed: (samples) => {
      const stream = extractor.createStream();
      stream.acceptWaveform({ samples, sampleRate: 16_000 });
      stream.inputFinished();
      return normalize(Array.from(extractor.compute(stream)));
    },
  };
}
