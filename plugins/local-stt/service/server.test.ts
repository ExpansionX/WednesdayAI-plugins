import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Engine, TranscribeRequest } from "./engine.ts";
import { createSttServer, type ServiceState } from "./server.ts";
import { fakeVoicePrint } from "./test-voices.ts";
import { pcm16Wav } from "./test-wav.ts";

const TOKEN = "test-token";
let close: (() => void) | undefined;
afterEach(() => close?.());

async function start(state: ServiceState) {
  const server = createSttServer({
    token: TOKEN,
    modelId: "parakeet-tdt-0.6b-v3",
    state: () => state,
    voicePrint: async () => fakeVoicePrint(),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const noVad = {
  frameSamples: 512,
  open: () => ({
    streamFeed: async () => ({ probs: [] }),
    streamFlush: async () => ({ probs: [] }),
    dispose: () => {},
  }),
};

function fakeEngine(calls: TranscribeRequest[]): Engine {
  return {
    sampleRate: 16_000,
    backend: "cpu",
    transcribeWords: async () => ({ text: "", words: [] }),
    transcribe: async (req) => {
      calls.push(req);
      return "hello Kubernetes";
    },
  };
}

function upload(fields: Record<string, string | string[]> = {}) {
  const form = new FormData();
  form.append(
    "file",
    new Blob(
      [
        new Uint8Array(
          pcm16Wav(
            Array.from({ length: 1600 }, () => 0.1),
            16_000,
          ),
        ),
      ],
      { type: "audio/wav" },
    ),
    "take.wav",
  );
  form.append("model", "parakeet-tdt-0.6b-v3");
  for (const [key, value] of Object.entries(fields)) {
    for (const v of [value].flat()) form.append(key, v);
  }
  return form;
}

const auth = { authorization: `Bearer ${TOKEN}` };

describe("wednesdayai-stt server", () => {
  it("reports loading on /healthz without a token, then ready with the backend", async () => {
    const loading = await start({ status: "loading" });
    const res = await fetch(`${loading}/healthz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "loading" });
    close?.();
    const ready = await start({ status: "ready", engine: fakeEngine([]), vad: noVad });
    expect(await (await fetch(`${ready}/healthz`)).json()).toEqual({
      status: "ready",
      model: "parakeet-tdt-0.6b-v3",
      backend: "cpu",
    });
  });

  it("rejects a transcription without the bearer token", async () => {
    const url = await start({ status: "ready", engine: fakeEngine([]), vad: noVad });
    const res = await fetch(`${url}/v1/audio/transcriptions`, { method: "POST", body: upload() });
    expect(res.status).toBe(401);
  });

  it("answers 503 while the model is still loading", async () => {
    const url = await start({ status: "loading" });
    const res = await fetch(`${url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: auth,
      body: upload(),
    });
    expect(res.status).toBe(503);
  });

  it("transcribes an OpenAI-style upload, passing language and vocabulary terms", async () => {
    const calls: TranscribeRequest[] = [];
    const url = await start({ status: "ready", engine: fakeEngine(calls), vad: noVad });
    const res = await fetch(`${url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: auth,
      body: upload({
        language: "en",
        prompt: "Transcribe the audio.",
        vocabulary: ["Kubernetes", " pnpm "],
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "hello Kubernetes" });
    expect(calls[0]?.language).toBe("en");
    expect(calls[0]?.vocabulary).toEqual(["Kubernetes", "pnpm"]);
    expect(calls[0]?.samples.length).toBe(1600);
  });

  it("returns plain text for response_format=text", async () => {
    const url = await start({ status: "ready", engine: fakeEngine([]), vad: noVad });
    const res = await fetch(`${url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: auth,
      body: upload({ response_format: "text" }),
    });
    expect(await res.text()).toBe("hello Kubernetes");
  });

  it("answers 400 when the file field is missing", async () => {
    const url = await start({ status: "ready", engine: fakeEngine([]), vad: noVad });
    const form = new FormData();
    form.append("model", "x");
    const res = await fetch(`${url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: auth,
      body: form,
    });
    expect(res.status).toBe(400);
  });

  it("answers 413 to a chunked upload past the limit without buffering it all", async () => {
    const url = await start({ status: "ready", engine: fakeEngine([]), vad: noVad });
    const big = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 40) controller.enqueue(big);
        else controller.close();
      },
    });
    const res = await fetch(`${url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { ...auth, "content-type": "multipart/form-data; boundary=x" },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
  });

  it("refuses a malformed upgrade target instead of crashing", async () => {
    const url = await start({ status: "ready", engine: fakeEngine([]), vad: noVad });
    const { port } = new URL(url);
    const reply = await new Promise<string>((resolve) => {
      const socket = connect(Number(port), "127.0.0.1", () =>
        socket.write(
          "GET //[ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        ),
      );
      socket.on("data", (d) => resolve(String(d)));
    });
    expect(reply).toMatch(/^HTTP\/1.1 400/);
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
  });
});
