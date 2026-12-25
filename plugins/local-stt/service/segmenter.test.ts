import { describe, expect, it } from "vitest";
import { PauseSegmenter, type SegmentEvent } from "./segmenter.ts";

const FRAME = 512;
const RATE = 16_000;
// 32 ms frames: 0.25 s of speech is 8 frames, a 0.5 s pause 16.
const speech = (frames: number) => Array.from({ length: frames }, () => 0.9);
const silence = (frames: number) => Array.from({ length: frames }, () => 0.05);

function run(probs: number[], pauseMs = 500): SegmentEvent[] {
  const seg = new PauseSegmenter({ sampleRate: RATE, frameSamples: FRAME, pauseMs });
  seg.push(new Float32Array(probs.length * FRAME).fill(0.1));
  return [...seg.score(probs), ...seg.flush()];
}

describe("PauseSegmenter", () => {
  it("cuts a phrase at a pause and marks it as an end of turn", () => {
    const events = run([...silence(5), ...speech(20), ...silence(20)]);
    expect(events.map((e) => e.kind).filter((kind) => kind !== "interim")).toEqual([
      "speech-start",
      "phrase",
    ]);
    const phrase = events.at(-1) as Extract<SegmentEvent, { kind: "phrase" }>;
    expect(phrase.pause).toBe(true);
    expect(phrase.speech.length * FRAME).toBe(phrase.samples.length);
    expect(phrase.speech.indexOf(true)).toBe(5);
    expect(phrase.speech.lastIndexOf(true)).toBe(24);
    // Preroll (5 frames held) + speech (20) + a little of the pause, not all of it.
    expect(phrase.samples.length).toBeGreaterThanOrEqual(25 * FRAME);
    expect(phrase.samples.length).toBeLessThan(45 * FRAME);
  });

  it("looks at an open phrase early, as it grows, and at each short breath", () => {
    // 0.4 s of speech is 13 frames, 0.8 s is 25, a 0.2 s breath 7.
    const at = (probs: number[]) =>
      run(probs, 2000)
        .filter((e) => e.kind === "interim")
        .map((e) => e.samples.length / FRAME);
    expect(at(speech(12))).toEqual([]);
    expect(at(speech(13))).toEqual([13]);
    expect(at(speech(13 + 25))).toEqual([13, 38]);
    // "Stop": too short for the first look, so the breath after it is what gives the word.
    expect(at([...speech(9), ...silence(40)])).toEqual([16]);
    expect(at([...speech(4), ...silence(80)])).toEqual([]);
  });

  it("never makes a phrase out of a click", () => {
    expect(run([...silence(5), ...speech(3), ...silence(30)])).toEqual([]);
  });

  it("gives the open phrase at the end of input without calling it a pause", () => {
    const events = run([...speech(20)]);
    expect(events.at(-1)).toMatchObject({ kind: "phrase", pause: false });
  });

  it("keeps two phrases apart when the speaker pauses between them", () => {
    const events = run([...speech(20), ...silence(20), ...speech(20), ...silence(20)]);
    expect(events.filter((e) => e.kind === "phrase")).toHaveLength(2);
  });

  it("splits a 25 s monologue at the decode bound and still reports one speech start", () => {
    const events = run(speech(Math.ceil((25 * RATE) / FRAME)));
    expect(events.filter((e) => e.kind === "speech-start")).toHaveLength(1);
    const phrases = events.filter((e) => e.kind === "phrase");
    expect(phrases).toHaveLength(2);
    expect(phrases.every((p) => p.kind === "phrase" && !p.pause)).toBe(true);
  });

  const BOUND = Math.ceil((20 * RATE) / FRAME); // 625 frames

  it.each([BOUND - 1, BOUND, BOUND + 1])(
    "never yields an empty phrase around the decode bound (%i frames)",
    (n) => {
      const phrases = run(speech(n)).filter((e) => e.kind === "phrase");
      expect(phrases.length).toBeGreaterThan(0);
      expect(phrases.every((p) => p.kind === "phrase" && p.samples.length > 0)).toBe(true);
    },
  );

  it("ends the turn with no audio when the pause comes right after a decode-bound cut", () => {
    const events = run([...speech(BOUND), ...silence(20)]);
    expect(events.at(-1)).toMatchObject({ kind: "phrase", pause: true });
    expect((events.at(-1) as { samples: Float32Array }).samples.length).toBe(0);
  });

  it("drops 20 s of near-threshold hum after a single loud frame", () => {
    expect(run([0.9, ...Array.from({ length: BOUND + 10 }, () => 0.4)])).toEqual([]);
  });
});
