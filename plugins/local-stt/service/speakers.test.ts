import { describe, expect, it } from "vitest";
import { splitByVoice } from "./speakers.ts";
import { fakeVoicePrint, tone } from "./test-voices.ts";

const FRAME = 512;
const RATE = 16_000;
const dad = { id: "dad", model: "test", embedding: [1, 0] };
const word = (text: string, startMs: number, endMs = startMs + 80) => ({ text, startMs, endMs });

/** Stretches of `[seconds, loudness]`; loudness 0 is a gap. */
function phrase(parts: [number, number][], words: ReturnType<typeof word>[]) {
  const sounds = parts.map(([seconds, level]) => tone(seconds, level));
  const samples = Float32Array.from(sounds.flatMap((s) => Array.from(s)));
  const speech = Array.from({ length: Math.ceil(samples.length / FRAME) }, (_, i) =>
    samples.subarray(i * FRAME, (i + 1) * FRAME).some((s) => s !== 0),
  );
  return {
    text: words.map((w) => w.text).join(" "),
    words,
    samples,
    speech,
    frameSamples: FRAME,
    sampleRate: RATE,
    voices: [dad],
    print: fakeVoicePrint(),
  };
}

describe("splitByVoice", () => {
  it("gives each person the words said in their stretch, a short answer included", () => {
    const lines = splitByVoice(
      phrase(
        [
          [1, 0.1],
          [0.5, 0],
          [0.12, 0.4],
        ],
        [word("Shall", 100), word("we?", 700), word("Yes!", 1550)],
      ),
    );
    expect(lines).toEqual([
      { text: "Shall we?", match: "known", voiceId: "dad" },
      { text: "Yes!", match: "other" },
    ]);
  });

  it("keeps one person's sentence whole across a gap too short to be a reply", () => {
    const lines = splitByVoice(
      phrase(
        [
          [1, 0.1],
          [0.2, 0],
          [1, 0.1],
        ],
        [word("one", 100), word("two", 1500)],
      ),
    );
    expect(lines).toEqual([{ text: "one two", match: "known", voiceId: "dad" }]);
  });

  it("gives a word timed inside a gap to the nearer stretch, so no word is lost", () => {
    const parts: [number, number][] = [
      [1, 0.1],
      [1, 0],
      [1, 0.4],
    ];
    const lines = splitByVoice(
      phrase(parts, [word("a", 100), word("b", 1100), word("c", 1850), word("d", 2500)]),
    );
    expect(lines.map((l) => l.text)).toEqual(["a b", "c d"]);
  });

  it("is unsure, but keeps the words, when the model gives no word times", () => {
    expect(splitByVoice({ ...phrase([[1, 0.1]], []), text: "hello" })).toEqual([
      { text: "hello", match: "unsure" },
    ]);
  });
});
