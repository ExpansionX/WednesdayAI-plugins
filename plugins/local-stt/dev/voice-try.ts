// Try telling voices apart with your own microphone (not shipped, nothing installed or saved).
//   node dev/voice-try.ts   then open http://localhost:8190
// Starts its own speech service on a spare port. The first run downloads about 770 MB of models to
// ~/.cache/wednesdayai-voice-try; delete that folder afterwards. Voices live in memory until you stop it.
// STT_PORT and STT_TOKEN point it at a service that is already running instead.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocketServer } from "ws";
import { sttPaths } from "../service/paths.ts";
import { pcm16Wav } from "../service/test-wav.ts";
import {
  createLocalRealtimeProvider,
  type KnownVoice,
  VoiceEnrolRefusedError,
} from "../src/realtime-provider.ts";

const PORT = 8190;
const sttPort = process.env.STT_PORT ?? "8199";
const token = process.env.STT_TOKEN ?? "voice-try";
if (!process.env.STT_PORT) {
  const stateDir = join(homedir(), ".cache", "wednesdayai-voice-try");
  const { tokenFile } = sttPaths(stateDir);
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const main = join(import.meta.dirname, "..", "service", "main.ts");
  const service = spawn(process.execPath, [main, "--port", sttPort, "--state-dir", stateDir], {
    stdio: "inherit",
  });
  process.on("exit", () => service.kill());
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => process.exit(0));
  }
}

const providerConfig = {
  baseUrl: `http://127.0.0.1:${sttPort}/v1`,
  apiKey: token,
  commitStrategy: "vad",
  endOfTurnSilenceMs: 1200,
};
const provider = createLocalRealtimeProvider();
const voices: KnownVoice[] = [];

function pcmToWav(pcm: Buffer): Buffer {
  const samples = Array.from({ length: pcm.length >> 1 }, (_, i) => pcm.readInt16LE(i * 2) / 32768);
  return Buffer.from(pcm16Wav(samples, 16_000));
}

// Only this page may use the microphone feed: another site open in the browser can't.
const origins = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(readFileSync(join(import.meta.dirname, "voice-try.html")));
    return;
  }
  if (req.method === "GET" && url.pathname === "/ready") {
    const health = await fetch(`http://127.0.0.1:${sttPort}/healthz`).catch(() => null);
    reply(200, { ready: health?.ok === true, voices: voices.map((known) => known.id) });
    return;
  }
  if (
    req.method === "POST" &&
    url.pathname === "/voice" &&
    origins.includes(req.headers.origin ?? "")
  ) {
    const id = url.searchParams.get("name")?.trim() || "Grown-up";
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      const voice = await provider.enrolVoice({
        providerConfig,
        audio: {
          buffer: pcmToWav(Buffer.concat(chunks)),
          fileName: "voice.wav",
          mime: "audio/wav",
        },
      });
      const at = voices.findIndex((known) => known.id === id);
      voices.splice(at < 0 ? voices.length : at, at < 0 ? 0 : 1, { id, ...voice });
      reply(200, { voices: voices.map((known) => known.id) });
    } catch (err) {
      const code = err instanceof VoiceEnrolRefusedError ? err.code : "failed";
      console.error(err);
      reply(422, { code });
    }
    return;
  }
  reply(404, {});
});

new WebSocketServer({
  server,
  path: "/live",
  verifyClient: ({ origin }: { origin: string }) => origins.includes(origin),
}).on("connection", (ws) => {
  const early: Buffer[] = [];
  let connected = false;
  const session = provider.createSession({
    providerConfig,
    voices,
    onPartial: () => {},
    onTranscript: () => {},
    onSpeechStart: () => ws.send(JSON.stringify({ type: "hearing" })),
    onEndOfTurn: (r) => ws.send(JSON.stringify({ type: "lines", lines: r.segments ?? [] })),
    onError: (err) => console.error(err),
    onClose: () => ws.close(),
  });
  ws.on("message", (data) => {
    const audio = data as Buffer;
    if (connected) {
      session.sendAudio(audio);
    } else {
      early.push(audio);
    }
  });
  ws.on("close", () => session.close());
  session.connect().then(
    () => {
      connected = true;
      early.forEach((audio) => session.sendAudio(audio));
    },
    (err: unknown) => {
      console.error(err);
      ws.close();
    },
  );
});

server.listen(PORT, "127.0.0.1", () => console.log(`Open http://localhost:${PORT}`));
