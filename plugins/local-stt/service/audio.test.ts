import { describe, expect, it } from "vitest";
import { decodeAudio, decodeWav, resample, UnsupportedAudioError } from "./audio.ts";
import { pcm16Wav } from "./test-wav.ts";

describe("decodeWav", () => {
  it("downmixes stereo PCM16 to mono", () => {
    const pcm = decodeWav(pcm16Wav([0.5, 0.5, -0.5, 0.5], 16_000, 2));
    expect(pcm?.sampleRate).toBe(16_000);
    expect(Array.from(pcm!.samples).map((s) => Math.round(s * 100) / 100)).toEqual([0.5, 0]);
  });

  it("reads to the end when a streaming writer left the data size at 0", () => {
    const wav = pcm16Wav([0.25, 0.25, 0.25], 16_000);
    Buffer.from(wav.buffer).writeUInt32LE(0, 40);
    expect(decodeWav(wav)?.samples.length).toBe(3);
  });

  it("returns null for anything that is not RIFF/WAVE", () => {
    expect(decodeWav(new TextEncoder().encode("OggS not a wav file"))).toBeNull();
  });

  it("rejects 8-bit WAV rather than decoding noise", () => {
    const wav = pcm16Wav([0, 0], 16_000);
    Buffer.from(wav.buffer).writeUInt16LE(8, 34);
    expect(() => decodeWav(wav)).toThrow(UnsupportedAudioError);
  });
});

describe("resample", () => {
  it("halves the sample count from 32 kHz to 16 kHz", () => {
    const out = resample({ samples: new Float32Array(3200).fill(0.1), sampleRate: 32_000 }, 16_000);
    expect(out.samples.length).toBe(1600);
    expect(out.samples[800]).toBeCloseTo(0.1);
  });
});

describe("decodeAudio", () => {
  it("decodes a 48 kHz WAV to the model's rate", async () => {
    const pcm = await decodeAudio(
      pcm16Wav(
        Array.from({ length: 4800 }, () => 0.2),
        48_000,
      ),
      16_000,
    );
    expect(pcm.sampleRate).toBe(16_000);
    expect(pcm.samples.length).toBe(1600);
  });
});
