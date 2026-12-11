import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { sttPaths } from "../service/paths.ts";
import {
  launchdLabel,
  launchdPlist,
  systemdUnit,
  type ServiceSpec,
  type UnitFile,
} from "./unit.ts";

const run = promisify(execFile);

type Command = Parameters<Parameters<OpenClawPluginApi["registerCli"]>[0]>[0]["program"];

export const SERVICE_ID = "wednesdayai-stt";
export const DEFAULT_PORT = 8178;
export const TOKEN_ENV = "WEDNESDAYAI_STT_TOKEN";
const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "service", "main.ts");

export type InstallOptions = { host: string; port: number; model: string; memoryMax: string };

export function serviceSpec(opts: InstallOptions, stateDir: string): ServiceSpec {
  return {
    id: SERVICE_ID,
    description: "WednesdayAI local speech-to-text (Parakeet)",
    command: [
      process.execPath,
      MAIN,
      "--host",
      opts.host,
      "--port",
      String(opts.port),
      "--model",
      opts.model,
      "--state-dir",
      stateDir,
    ],
    env: { NODE_ENV: "production" },
    memoryMax: opts.memoryMax,
    logFile: join(stateDir, "logs", `${SERVICE_ID}.log`),
  };
}

/** The service and the gateway share one secret: the token file, mirrored into the gateway's .env. */
export async function ensureToken(stateDir: string): Promise<string> {
  const { dir, tokenFile } = sttPaths(stateDir);
  const existing = await readFile(tokenFile, "utf8").catch(() => "");
  if (existing.trim()) {
    return existing.trim();
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  return token;
}

/** Adds the token to $STATE_DIR/.env unless the variable is already set there; true when added. */
export async function ensureEnvToken(stateDir: string, token: string): Promise<boolean> {
  const envFile = join(stateDir, ".env");
  const current = await readFile(envFile, "utf8").catch(() => "");
  if (new RegExp(`^\\s*${TOKEN_ENV}=`, "m").test(current)) {
    return false;
  }
  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  await writeFile(envFile, `${current}${prefix}${TOKEN_ENV}=${token}\n`, { mode: 0o600 });
  return true;
}

function unitFor(spec: ServiceSpec): UnitFile {
  return process.platform === "darwin" ? launchdPlist(spec) : systemdUnit(spec);
}

async function activate(unit: UnitFile): Promise<void> {
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 501}`;
    await run("launchctl", ["bootout", domain, unit.path]).catch(() => {});
    await run("launchctl", ["bootstrap", domain, unit.path]);
    return;
  }
  await run("systemctl", ["--user", "daemon-reload"]);
  await run("systemctl", ["--user", "enable", "--now", `${SERVICE_ID}.service`]);
  await run("systemctl", ["--user", "restart", `${SERVICE_ID}.service`]);
}

async function deactivate(): Promise<void> {
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 501}`;
    await run("launchctl", ["bootout", `${domain}/${launchdLabel({ id: SERVICE_ID })}`]).catch(
      () => {},
    );
    return;
  }
  await run("systemctl", ["--user", "disable", "--now", `${SERVICE_ID}.service`]).catch(() => {});
}

export function registerSttCli(program: Command, print: (line: string) => void): void {
  const stt = program.command("stt").description("Local speech-to-text service (Parakeet)");

  stt
    .command("install")
    .description(
      "Install and start the wednesdayai-stt service; downloads the model on first start",
    )
    .option("--host <host>", "Address to listen on", "127.0.0.1")
    .option("--port <port>", "Port to listen on", String(DEFAULT_PORT))
    .option("--model <id>", "Speech model", "parakeet-tdt-0.6b-v3")
    .option("--memory-max <size>", "Memory limit (Linux)", "3G")
    .action(async (raw: { host: string; port: string; model: string; memoryMax: string }) => {
      const opts = { ...raw, port: Number(raw.port) };
      const { stateDir } = sttPaths();
      const token = await ensureToken(stateDir);
      const spec = serviceSpec(opts, stateDir);
      const unit = unitFor(spec);
      await mkdir(dirname(unit.path), { recursive: true });
      await mkdir(dirname(spec.logFile), { recursive: true });
      await writeFile(unit.path, unit.content);
      await activate(unit);
      print(`Installed ${unit.path} and started ${SERVICE_ID}.`);
      if (await ensureEnvToken(stateDir, token)) {
        print(
          `Added ${TOKEN_ENV} to ${join(stateDir, ".env")}. Restart the gateway to pick it up.`,
        );
      }
      if (opts.host !== "127.0.0.1" || opts.port !== DEFAULT_PORT) {
        const host = opts.host === "0.0.0.0" ? "127.0.0.1" : opts.host;
        print(
          `Set models.providers.local-stt.baseUrl to http://${host}:${opts.port}/v1 for the gateway.`,
        );
      }
      print(
        `The first start downloads the model; \`wednesdayai stt status\` shows when it is ready.`,
      );
    });

  stt
    .command("uninstall")
    .description("Stop and remove the wednesdayai-stt service (keeps the model and token)")
    .action(async () => {
      const { stateDir } = sttPaths();
      const unit = unitFor(serviceSpec({ host: "", port: 0, model: "", memoryMax: "" }, stateDir));
      await deactivate();
      await rm(unit.path, { force: true });
      if (process.platform !== "darwin") {
        await run("systemctl", ["--user", "daemon-reload"]).catch(() => {});
      }
      print(`Removed ${unit.path}.`);
    });

  stt
    .command("status")
    .description("Show whether the service is up and its model loaded")
    .option("--url <url>", "Service base URL", `http://127.0.0.1:${DEFAULT_PORT}`)
    .action(async (opts: { url: string }) => {
      try {
        const res = await fetch(`${opts.url.replace(/\/+$/, "").replace(/\/v1$/, "")}/healthz`);
        print(JSON.stringify(await res.json()));
      } catch (err) {
        print(`Not reachable at ${opts.url}: ${String(err)}`);
        process.exitCode = 1;
      }
    });
}
