import { describe, expect, it } from "vitest";
import type { Vad } from "./engine.ts";
import { fakeVoicePrint, loudIsSpeech, tone } from "./test-voices.ts";
import { enrolVoice, matchVoice, VoiceEnrolError } from "./voiceprint.ts";

const unit = (degrees: number) => [
  Math.cos((degrees * Math.PI) / 180),
  Math.sin((degrees * Math.PI) / 180),
];
const known = (id: string, degrees: number) => ({ id, model: "test", embedding: unit(degrees) });

describe("matchVoice", () => {
  const dad = known("dad", 0);

  it("names a voice that is clearly close to a known one", () => {
    expect(matchVoice(unit(30), [dad])).toEqual({ match: "known", voiceId: "dad" });
  });

  it("calls a clearly different voice other", () => {
    expect(matchVoice(unit(90), [dad])).toEqual({ match: "other" });
  });

  it("is unsure in between", () => {
    // cos 72 degrees = 0.31, between the two thresholds.
    expect(matchVoice(unit(72), [dad])).toEqual({ match: "unsure" });
  });

  it("picks the closest of several, and is unsure when two are as close as each other", () => {
    const pop = known("pop", 60);
    expect(matchVoice(unit(5), [dad, pop])).toEqual({ match: "known", voiceId: "dad" });
    expect(matchVoice(unit(30), [dad, pop])).toEqual({ match: "unsure" });
  });

  it("is unsure when no voice is known, rather than calling everyone other", () => {
    expect(matchVoice(unit(0), [])).toEqual({ match: "unsure" });
  });
});

describe("enrolVoice", () => {
  const vad: Vad = loudIsSpeech();
  const print = fakeVoicePrint();
  const silence = () => tone(0.8, 0);

  it("gives one unit-length embedding of the speech, and how much speech there was", async () => {
    const parts = [1, 2, 3, 4].flatMap(() => [tone(4, 0.1), silence()]);
    const voice = await enrolVoice(parts, vad, print);
    expect(voice.model).toBe("test");
    expect(voice.embedding[0]).toBeCloseTo(1);
    expect(voice.embedding[1]).toBeCloseTo(0);
    expect(voice.speechSeconds).toBeGreaterThan(15);
    expect(voice.speechSeconds).toBeLessThan(20);
  });

  it("refuses too little speech", async () => {
    await expect(enrolVoice([tone(4, 0.1), silence()], vad, print)).rejects.toMatchObject({
      code: "too_short",
    });
  });

  it("refuses a recording with a second voice in it, so a child who joins in is never saved", async () => {
    const parts = [0.1, 0.1, 0.1, 0.1, 0.4].flatMap((level) => [tone(3, level), silence()]);
    const failed = enrolVoice(parts, vad, print);
    await expect(failed).rejects.toBeInstanceOf(VoiceEnrolError);
    await expect(failed).rejects.toMatchObject({ code: "more_than_one_voice" });
  });
});
