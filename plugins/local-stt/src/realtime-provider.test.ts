import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Engine, Vad } from "../service/engine.ts";
import { WebSocket } from "ws";
import { createSttServer, stopSttServer } from "../service/server.ts";
import { createLocalRealtimeProvider, realtimeUrl } from "./realtime-provider.ts";

// A fake Silero: a frame is speech when it is loud. The real engine and VAD run in the Mac check.
const FRAME = 512;
const fakeVad: Vad = {
  frameSamples: FRAME,
  open: () => {
    let held: number[] = [];
    const score = (flush: boolean) => {
      const probs: number[] = [];
      while (held.length >= FRAME || (flush && held.length > 0)) {
        const frame = held.splice(0, FRAME);
        probs.push(Math.max(...frame.map(Math.abs)) > 0.05 ? 0.9 : 0.0);
      }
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

let phraseCount = 0;
const engine: Engine = {
  sampleRate: 16_000,
  backend: "cpu",
  transcribe: async ({ samples }) =>
    `phrase ${++phraseCount} (${Math.round(samples.length / 1600) / 10}s)`,
};

let close: (() => void) | undefined;
afterEach(() => {
  close?.();
  phraseCount = 0;
});

async function service(onUpgrade?: (url: URL) => void) {
  const server = createSttServer({
    token: "tok",
    modelId: "parakeet-tdt-0.6b-v3",
    state: () => ({ status: "ready", engine, vad: fakeVad }),
    log: () => {},
  });
  server.on("upgrade", (req) => onUpgrade?.(new URL(req.url!, "http://localhost")));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

function pcm(seconds: number, amplitude: number): Buffer {
  const out = Buffer.alloc(Math.round(seconds * 16_000) * 2);
  for (let i = 0; i < out.length / 2; i++)
    out.writeInt16LE(Math.round(amplitude * 32767 * (i % 2 ? 1 : -1)), i * 2);
  return out;
}

function recorder() {
  const events: string[] = [];
  let closed!: () => void;
  const done = new Promise<void>((resolve) => (closed = resolve));
  return {
    events,
    done,
    callbacks: {
      onSpeechStart: () => events.push("speech_start"),
      onPartial: (r: { text: string }) => events.push(`partial:${r.text}`),
      onTranscript: (r: { text: string }) => events.push(`transcript:${r.text}`),
      onEndOfTurn: (r: { text: string }) => events.push(`end_of_turn:${r.text}`),
      onError: (e: Error) => events.push(`error:${e.message}`),
      onClose: () => closed(),
    },
  };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
}

describe("local-stt realtime provider against the real service", () => {
  it.each([
    {
      name: "passes the requested vocabulary",
      vocabulary: ["Kubernetes", "WebSocket"] as readonly string[],
      expected: ["Kubernetes", "WebSocket"],
    },
    {
      name: "sends distinct trimmed non-empty terms",
      vocabulary: [" Kubernetes ", "", "  ", "WebSocket", "Kubernetes", " WebSocket\t"],
      expected: ["Kubernetes", "WebSocket"],
    },
    {
      name: "caps vocabulary at 200 distinct non-empty terms",
      vocabulary: ["", " term-0 ", "term-0", ...Array.from({ length: 202 }, (_, i) => `term-${i}`)],
      expected: Array.from({ length: 200 }, (_, i) => `term-${i}`),
    },
    { name: "omits vocabulary when absent", vocabulary: undefined, expected: [] },
    { name: "omits vocabulary when empty", vocabulary: [], expected: [] },
    {
      name: "omits vocabulary when all terms are blank",
      vocabulary: ["", " ", "\t"],
      expected: [],
    },
  ])("$name on the connected WebSocket URL", async ({ vocabulary, expected }) => {
    let connectedUrl: URL | undefined;
    const baseUrl = await service((url) => (connectedUrl = url));
    const rec = recorder();
    const session = createLocalRealtimeProvider({}).createSession({
      providerConfig: { baseUrl, apiKey: "tok" },
      ...(vocabulary === undefined ? {} : { vocabulary }),
      ...rec.callbacks,
    });
    await session.connect();
    session.close();
    await rec.done;
    expect(connectedUrl?.searchParams.getAll("vocabulary")).toEqual(expected);
    expect(connectedUrl?.searchParams.has("vocabulary")).toBe(expected.length > 0);
  });

  it("Voice (vad): ends a turn at each pause, with speech start first", async () => {
    const baseUrl = await service();
    const rec = recorder();
    const session = createLocalRealtimeProvider({}).createSession({
      providerConfig: { baseUrl, apiKey: "tok", commitStrategy: "vad", endOfTurnSilenceMs: 500 },
      ...rec.callbacks,
    });
    await session.connect();
    for (const chunk of [pcm(0.2, 0), pcm(1, 0.5), pcm(0.8, 0), pcm(1, 0.5), pcm(0.8, 0)])
      session.sendAudio(chunk);
    await until(() => rec.events.filter((e) => e.startsWith("end_of_turn")).length === 2);
    session.close();
    await rec.done;
    expect(rec.events.filter((e) => e.startsWith("end_of_turn")).length).toBe(2);
    expect(rec.events[0]).toBe("speech_start");
    expect(rec.events.find((e) => e.startsWith("transcript:"))).toMatch(/^transcript:phrase 1/);
    expect(rec.events.some((e) => e.startsWith("error"))).toBe(false);
  });

  it("Dictate (manual): live partials, then the whole take once at close", async () => {
    const baseUrl = await service();
    const rec = recorder();
    const session = createLocalRealtimeProvider({}).createSession({
      providerConfig: { baseUrl, apiKey: "tok" },
      ...rec.callbacks,
    });
    await session.connect();
    for (const chunk of [pcm(1, 0.5), pcm(0.8, 0), pcm(0.7, 0.5)]) session.sendAudio(chunk);
    await until(() => rec.events.some((e) => e.startsWith("partial")));
    session.close();
    await rec.done;
    const ends = rec.events.filter((e) => e.startsWith("end_of_turn"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatch(/^end_of_turn:phrase 1 .* phrase 2 /);
    expect(rec.events.at(-2)).toBe(`transcript:${ends[0]!.slice("end_of_turn:".length)}`);
  });

  it("commit(): reports the last phrase before a stop right after speaking, without an error", async () => {
    const baseUrl = await service();
    const rec = recorder();
    const session = createLocalRealtimeProvider({}).createSession({
      providerConfig: { baseUrl, apiKey: "tok" },
      ...rec.callbacks,
    });
    await session.connect();
    // Core's Dictate stop (#2969): commit(), wait for the committed text, then close().
    for (const chunk of [pcm(1, 0.5), pcm(0.8, 0), pcm(0.7, 0.5)]) session.sendAudio(chunk);
    session.commit();
    session.sendAudio(pcm(1, 0.5));
    await until(() => rec.events.some((e) => e.startsWith("end_of_turn")));
    session.close();
    await rec.done;
    const ends = rec.events.filter((e) => e.startsWith("end_of_turn"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatch(/^end_of_turn:phrase 1 .* phrase 2 /);
    expect(rec.events.some((e) => e.startsWith("error"))).toBe(false);
  });

  it("commit(): a silent take reports empty text, which core reads as no speech", async () => {
    const baseUrl = await service();
    const rec = recorder();
    const session = createLocalRealtimeProvider({}).createSession({
      providerConfig: { baseUrl, apiKey: "tok" },
      ...rec.callbacks,
    });
    await session.connect();
    session.sendAudio(pcm(1, 0));
    session.commit();
    await rec.done;
    expect(rec.events).toEqual(["transcript:", "end_of_turn:"]);
  });

  it("commit(): throws when the service connection is gone, so core can report the lost take", () => {
    const session = createLocalRealtimeProvider({}).createSession({
      providerConfig: { apiKey: "tok" },
      ...recorder().callbacks,
    });
    expect(() => session.commit()).toThrow(/not connected/);
  });

  it("refuses to connect with a wrong token", async () => {
    const baseUrl = await service();
    const session = createLocalRealtimeProvider({}).createSession({
      providerConfig: { baseUrl, apiKey: "nope" },
      ...recorder().callbacks,
    });
    await expect(session.connect()).rejects.toThrow(/HTTP 401/);
  });

  it("is configured by the env token or an apiKey, and builds the ws URL", () => {
    expect(createLocalRealtimeProvider({}).isConfigured({ providerConfig: {} })).toBe(false);
    expect(
      createLocalRealtimeProvider({ WEDNESDAYAI_STT_TOKEN: "t" }).isConfigured({
        providerConfig: {},
      }),
    ).toBe(true);
    expect(
      realtimeUrl({
        providerConfig: {
          baseUrl: "http://box:8178/v1/",
          commitStrategy: "vad",
          endOfTurnSilenceMs: 700,
        },
        locale: "en-AU",
      }),
    ).toBe("ws://box:8178/v1/realtime?mode=vad&silence_ms=700&language=en");
  });

  it("survives a null control frame and drops live streams on shutdown", async () => {
    const server = createSttServer({
      token: "tok",
      modelId: "parakeet-tdt-0.6b-v3",
      state: () => ({ status: "ready", engine, vad: fakeVad }),
      log: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime`, {
      headers: { authorization: "Bearer tok" },
    });
    await new Promise((resolve) => ws.on("open", resolve));
    ws.send("null");
    ws.send("[]");
    await new Promise((r) => setTimeout(r, 50));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    const closed = new Promise((resolve) => ws.on("close", resolve));
    await new Promise<void>((resolve) => stopSttServer(server, resolve));
    await closed;
  });
});
