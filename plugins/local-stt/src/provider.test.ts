import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Engine } from "../service/engine.ts";
import { createSttServer } from "../service/server.ts";
import { fakeVoicePrint } from "../service/test-voices.ts";
import { pcm16Wav } from "../service/test-wav.ts";
import { createLocalSttProvider } from "./provider.ts";

let close: (() => void) | undefined;
afterEach(() => close?.());

async function service(engine: Omit<Engine, "transcribeWords">) {
  const server = createSttServer({
    token: "tok",
    modelId: "parakeet-tdt-0.6b-v3",
    state: () => ({
      status: "ready",
      engine: { ...engine, transcribeWords: async () => ({ text: "", words: [] }) },
      vad: {
        frameSamples: 512,
        open: () => ({
          streamFeed: async () => ({ probs: [] }),
          streamFlush: async () => ({ probs: [] }),
          dispose: () => {},
        }),
      },
    }),
    voicePrint: async () => fakeVoicePrint(),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

const take = {
  buffer: Buffer.from(
    pcm16Wav(
      Array.from({ length: 1600 }, () => 0.1),
      16_000,
    ),
  ),
  fileName: "take.wav",
  mime: "audio/wav",
  timeoutMs: 5000,
};

describe("local-stt provider against the real service", () => {
  it("transcribes a take end to end with the bearer token", async () => {
    const languages: (string | undefined)[] = [];
    const baseUrl = await service({
      sampleRate: 16_000,
      backend: "cpu",
      transcribe: async (req) => {
        languages.push(req.language);
        return "turn the lights off";
      },
    });
    const provider = createLocalSttProvider();
    const result = await provider.transcribeAudio({
      ...take,
      apiKey: "tok",
      baseUrl,
      language: "en",
    });
    expect(result).toEqual({ text: "turn the lights off", model: "parakeet-tdt-0.6b-v3" });
    expect(languages).toEqual(["en"]);
    expect(provider.envVars).toEqual(["WEDNESDAYAI_STT_TOKEN"]);
  });

  it("surfaces a wrong token as an error, not an empty transcript", async () => {
    const baseUrl = await service({
      sampleRate: 16_000,
      backend: "cpu",
      transcribe: async () => "x",
    });
    await expect(
      createLocalSttProvider().transcribeAudio({ ...take, apiKey: "wrong", baseUrl }),
    ).rejects.toThrow(/HTTP 401/);
  });
});
