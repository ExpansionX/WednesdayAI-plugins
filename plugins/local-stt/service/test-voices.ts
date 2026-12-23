// Test helpers: a VAD that hears loud frames as speech, and voices told apart by loudness.
import type { Vad } from "./engine.ts";
import type { VoicePrint } from "./voiceprint.ts";

const FRAME = 512;

export function loudIsSpeech(): Vad {
  return {
    frameSamples: FRAME,
    open: () => {
      let held: number[] = [];
      const score = (flush: boolean) => {
        const probs: number[] = [];
        let at = 0;
        while (held.length - at >= FRAME || (flush && held.length > at)) {
          const loud = held.slice(at, at + FRAME).some((s) => Math.abs(s) > 0.05);
          at += FRAME;
          probs.push(loud ? 0.9 : 0);
        }
        held = held.slice(at);
        return { probs };
      };
      return {
        streamFeed: async (pcm) => {
          held = held.concat(Array.from(pcm));
          return score(false);
        },
        streamFlush: async () => score(true),
        dispose: () => {},
      };
    },
  };
}

/** `seconds` of 16 kHz sound at one loudness. */
export function tone(seconds: number, level: number): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * 16_000) }, (_, i) =>
    i % 2 ? level : -level,
  );
}

/** Loudness 0.1 is one voice ([1, 0]), 0.4 another ([0, 1]), 0.2 sounds like neither for sure. */
export function fakeVoicePrint(): VoicePrint {
  return {
    model: "test",
    dimension: 2,
    embed: (samples) => {
      const level = samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
      if (level < 0.15) {
        return [1, 0];
      }
      return level < 0.3 ? [0.3, Math.sqrt(1 - 0.09)] : [0, 1];
    },
  };
}
