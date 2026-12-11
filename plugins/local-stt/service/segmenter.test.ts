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
    expect(events.map((e) => e.kind)).toEqual(["speech-start", "phrase"]);
    const phrase = events[1] as Extract<SegmentEvent, { kind: "phrase" }>;
    expect(phrase.pause).toBe(true);
    // Preroll (5 frames held) + speech (20) + a little of the pause, not all of it.
    expect(phrase.samples.length).toBeGreaterThanOrEqual(25 * FRAME);
    expect(phrase.samples.length).toBeLessThan(45 * FRAME);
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
});
