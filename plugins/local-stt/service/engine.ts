import { availableParallelism } from "node:os";
import type { TranscribeModel } from "transcribe-cpp";

export type TranscribeRequest = {
  samples: Float32Array;
  /** ISO-639-1; absent = the model detects it. */
  language?: string;
  /** Names and terms to spell exactly (the pronunciation dictionary's written forms). */
  vocabulary?: readonly string[];
};

export type TimedWord = { text: string; startMs: number; endMs: number };

export type Engine = {
  readonly sampleRate: number;
  readonly backend: string;
  transcribe(req: TranscribeRequest): Promise<string>;
  /** The same text, with when each word was said. */
  transcribeWords(req: TranscribeRequest): Promise<{ text: string; words: TimedWord[] }>;
};

// Orca's 2026-11 benchmark: past ~8 threads decode slowed under load; half the logical CPUs
// is close to the performance cores on Apple silicon and SMT x86.
function decodeThreads(): number {
  const logical = availableParallelism();
  return Math.min(logical, 8, Math.max(4, Math.floor(logical / 2)));
}

/** Wraps one loaded model. Calls run one at a time: the native model holds one compute lock. */
export function createEngine(model: TranscribeModel): Engine {
  const { nativeSampleRate, languages } = model.capabilities;
  const takesVocabulary = model.supports("vocabulary");
  const session = model.createSession({ nThreads: decodeThreads() });
  let queue: Promise<unknown> = Promise.resolve();
  const decode = (req: TranscribeRequest, timestamps: "none" | "word") => {
    const language = req.language && languages.includes(req.language) ? req.language : undefined;
    const run = queue.then(() =>
      session.run(req.samples, {
        timestamps,
        ...(language ? { language } : {}),
        ...(takesVocabulary && req.vocabulary?.length ? { vocabulary: req.vocabulary } : {}),
      }),
    );
    queue = run.catch(() => {});
    return run;
  };
  return {
    sampleRate: nativeSampleRate || 16_000,
    backend: model.backend,
    transcribe: async (req) => (await decode(req, "none")).text.trim(),
    transcribeWords: async (req) => {
      const { text, words } = await decode(req, "word");
      return {
        text: text.trim(),
        words: words.map((w) => ({ text: w.text.trim(), startMs: w.t0Ms, endMs: w.t1Ms })),
      };
    },
  };
}

export async function loadEngine(modelPath: string): Promise<Engine> {
  const transcribe = await import("transcribe-cpp");
  await transcribe.initialize();
  const model = await transcribe.TranscribeModel.load(modelPath);
  return createEngine(model);
}

/** One live stream's Silero state; feed and flush return per-frame speech probabilities. */
export type VadStream = {
  streamFeed(pcm: Float32Array): Promise<{ probs: number[] }>;
  streamFlush(): Promise<{ probs: number[] }>;
  dispose(): void;
};

export type Vad = { readonly frameSamples: number; open(): VadStream };

/** Silero VAD for pause detection; tiny and per-frame, so it stays on the CPU. */
export async function loadVad(path: string, sampleRate: number): Promise<Vad> {
  const transcribe = await import("transcribe-cpp");
  const model = await transcribe.TranscribeModel.load(path, { backend: "cpu" });
  if (model.vadInfo.sampleRate !== sampleRate) {
    model.dispose();
    throw new Error(
      `Silero VAD runs at ${model.vadInfo.sampleRate} Hz; the speech model takes ${sampleRate} Hz`,
    );
  }
  return {
    frameSamples: model.vadInfo.frameSamples,
    open: () => {
      const session = model.createVadSession({ nThreads: 1 });
      return {
        // The binding borrows the PCM until the call settles, so it gets its own copy.
        streamFeed: (pcm) => session.streamFeed(new Float32Array(pcm)),
        streamFlush: () => session.streamFlush(),
        dispose: () => session.dispose(),
      };
    },
  };
}
