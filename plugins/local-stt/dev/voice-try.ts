// Try telling voices apart with your own microphone (not shipped, nothing installed or saved).
//   node dev/voice-try.ts   then open http://localhost:8190
//   node dev/voice-try.ts --phone   to open it on a phone on the same network
// Phones only allow the microphone over HTTPS, so --phone listens on every address with a
// certificate made for this run; the phone's browser warns about it once.
// Starts its own speech service on a spare port. The first run downloads about 770 MB of models to
// ~/.cache/wednesdayai-voice-try; delete that folder afterwards. Voices live in memory until you stop it.
// STT_PORT and STT_TOKEN point it at a service that is already running instead.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { isIPv4 } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sttPaths } from "../service/paths.ts";
import { pcm16Wav } from "../service/test-wav.ts";
import {
  createLocalRealtimeProvider,
  type KnownVoice,
  type TranscriptionSession,
  VoiceEnrolRefusedError,
  type VoiceSegment,
} from "../src/realtime-provider.ts";

const PORT = 8190;
const phone = process.argv.includes("--phone");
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

/** Only this page may send audio: not another site open in the browser, nor one renamed to us. */
function fromThisPage(origin: string | undefined, host: string | undefined): boolean {
  const name = host?.split(":")[0] ?? "";
  return (
    (name === "localhost" || isIPv4(name)) && origin === `${phone ? "https" : "http"}://${host}`
  );
}

async function bodyOf(req: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

type Listening = {
  session: TranscriptionSession;
  connected: Promise<void>;
  lines: VoiceSegment[];
  idle: NodeJS.Timeout;
};
const listening = new Map<string, Listening>();

/** The page posts audio and gets back the lines finished since; it stops by going quiet. */
function listen(id: string): Listening {
  const known = listening.get(id);
  if (known) {
    known.idle.refresh();
    return known;
  }
  const lines: VoiceSegment[] = [];
  const session = provider.createSession({
    providerConfig,
    voices,
    onPartial: () => {},
    onTranscript: () => {},
    onSpeechStart: () => {},
    onEndOfTurn: (r) => lines.push(...(r.segments ?? [])),
    onError: (err) => console.error(err),
    onClose: () => listening.delete(id),
  });
  const started: Listening = {
    session,
    connected: session.connect(),
    lines,
    idle: setTimeout(() => session.close(), 10_000),
  };
  listening.set(id, started);
  return started;
}

const handle: RequestListener = async (req, res) => {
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
    fromThisPage(req.headers.origin, req.headers.host)
  ) {
    const id = url.searchParams.get("name")?.trim() || "Grown-up";
    try {
      const voice = await provider.enrolVoice({
        providerConfig,
        audio: {
          buffer: pcmToWav(await bodyOf(req)),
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
  if (
    req.method === "POST" &&
    url.pathname === "/audio" &&
    fromThisPage(req.headers.origin, req.headers.host)
  ) {
    try {
      const audio = await bodyOf(req);
      const { session, connected, lines } = listen(url.searchParams.get("id") ?? "");
      await connected;
      session.sendAudio(audio);
      reply(200, { lines: lines.splice(0) });
    } catch (err) {
      console.error(err);
      reply(502, {});
    }
    return;
  }
  reply(404, {});
};

function ownAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter((address) => address.family === "IPv4" && !address.internal)
    .map((address) => address.address);
}

function certificate(addresses: string[]): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "voice-try-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  const names = ["DNS:localhost", ...addresses.map((address) => `IP:${address}`)].join(",");
  try {
    execFileSync(
      "openssl",
      // prettier-ignore
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=voice-try",
        "-addext", `subjectAltName=${names}`, "-keyout", key, "-out", cert],
      { stdio: "pipe" },
    );
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

if (phone) {
  const addresses = ownAddresses();
  createSecureServer(certificate(addresses), handle).listen(PORT, "0.0.0.0", () => {
    console.log("On your phone, on the same network, open one of these:");
    for (const address of addresses) {
      console.log(`  https://${address}:${PORT}`);
    }
    console.log("The browser will warn about the certificate once. Continue anyway.");
  });
} else {
  createServer(handle).listen(PORT, "127.0.0.1", () =>
    console.log(`Open http://localhost:${PORT}`),
  );
}
