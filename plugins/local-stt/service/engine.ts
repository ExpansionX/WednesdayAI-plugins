import { availableParallelism } from "node:os";
import type { TranscribeModel } from "transcribe-cpp";

export type TranscribeRequest = {
  samples: Float32Array;
  /** ISO-639-1; absent = the model detects it. */
  language?: string;
  /** Names and terms to spell exactly (the pronunciation dictionary's written forms). */
  vocabulary?: readonly string[];
};

export type Engine = {
  readonly sampleRate: number;
  readonly backend: string;
  transcribe(req: TranscribeRequest): Promise<string>;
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
  return {
    sampleRate: nativeSampleRate || 16_000,
    backend: model.backend,
    transcribe(req) {
      const language = req.language && languages.includes(req.language) ? req.language : undefined;
      const run = queue.then(async () => {
        const result = await session.run(req.samples, {
          timestamps: "none",
          ...(language ? { language } : {}),
          ...(takesVocabulary && req.vocabulary?.length ? { vocabulary: req.vocabulary } : {}),
        });
        return result.text.trim();
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}

export async function loadEngine(modelPath: string): Promise<Engine> {
  const transcribe = await import("transcribe-cpp");
  await transcribe.initialize();
  const model = await transcribe.TranscribeModel.load(modelPath);
  return createEngine(model);
}
