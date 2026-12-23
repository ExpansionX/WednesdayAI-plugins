// wednesdayai-stt: the local speech-to-text service. Runs as its own OS service unit
// (systemd user unit or launchd agent), never inside the gateway process.
// Started as `node service/main.ts` (Node 26 strips the types).
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loadEngine, loadVad } from "./engine.ts";
import { DEFAULT_MODEL_ID, ensureModel, findModel, SILERO_VAD, VOICE_MODEL } from "./models.ts";
import { createSttServer, stopSttServer, type ServiceState } from "./server.ts";
import { sttPaths } from "./paths.ts";
import { loadVoicePrint, type VoicePrint } from "./voiceprint.ts";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8178" },
    model: { type: "string", default: DEFAULT_MODEL_ID },
    "state-dir": { type: "string" },
  },
});

const log = (line: string) => process.stderr.write(`[wednesdayai-stt] ${line}\n`);
const paths = sttPaths(values["state-dir"]);
const model = findModel(values.model);
const token = (await readFile(paths.tokenFile, "utf8")).trim();
if (!token) {
  throw new Error(`Empty token file ${paths.tokenFile}; run \`wednesdayai stt install\``);
}

let loadedPrint: Promise<VoicePrint> | undefined;
function voicePrint(): Promise<VoicePrint> {
  loadedPrint ??= ensureModel(VOICE_MODEL, paths.modelsDir, log)
    .then((path) => loadVoicePrint(path, VOICE_MODEL.id))
    .catch((err: unknown) => {
      // The next use tries again (a cut download).
      loadedPrint = undefined;
      throw err;
    });
  return loadedPrint;
}

let state: ServiceState = { status: "loading" };
const server = createSttServer({ token, modelId: model.id, state: () => state, voicePrint, log });
server.listen(Number(values.port), values.host, () =>
  log(`listening on http://${values.host}:${values.port}`),
);

async function load() {
  const engine = await loadEngine(await ensureModel(model, paths.modelsDir, log));
  const vad = await loadVad(await ensureModel(SILERO_VAD, paths.modelsDir, log), engine.sampleRate);
  return { engine, vad };
}

load().then(
  ({ engine, vad }) => {
    state = { status: "ready", engine, vad };
    log(`ready: ${model.id} on ${engine.backend}`);
  },
  (err: unknown) => {
    state = { status: "failed", error: String(err) };
    log(`model failed to load: ${String(err)}`);
    // Exit so the unit's restart policy retries (a cut download, a busy GPU at boot).
    process.exitCode = 1;
    server.close();
  },
);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopSttServer(server, () => process.exit(0));
    // A decode stuck in native code must not hold the stop past the supervisor's patience.
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
