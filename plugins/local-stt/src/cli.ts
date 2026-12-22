import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { OpenClawPluginApi } from "wednesdayai/plugin-sdk";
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

// launchd starts services with only the system directories, which hides Homebrew's ffmpeg.
const SERVICE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** Homebrew deletes `Cellar/node/<version>` on upgrade; its `opt` link follows the new version. */
export function stableNodePath(execPath: string): string {
  const [, prefix, formula] =
    execPath.match(/^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/) ?? [];
  const linked = `${prefix}/opt/${formula}/bin/node`;
  return prefix && existsSync(linked) ? linked : execPath;
}

export type InstallOptions = { host: string; port: number; model: string; memoryMax: string };

export function serviceSpec(opts: InstallOptions, stateDir: string): ServiceSpec {
  return {
    id: SERVICE_ID,
    description: "WednesdayAI local speech-to-text (Parakeet)",
    command: [
      stableNodePath(process.execPath),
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
    env: { NODE_ENV: "production", PATH: SERVICE_PATH },
    memoryMax: opts.memoryMax,
    logFile: join(stateDir, "logs", `${SERVICE_ID}.log`),
  };
}

/** The token already in $STATE_DIR/.env, if any. */
export async function readEnvToken(stateDir: string): Promise<string | undefined> {
  const current = await readFile(join(stateDir, ".env"), "utf8").catch(() => "");
  const line = current.match(new RegExp(`^\\s*${TOKEN_ENV}=(.*)$`, "m"))?.[1]?.trim();
  return line?.replace(/^(["'])(.*)\1$/, "$2") || undefined;
}

/**
 * The service and the gateway share one secret: the token file, mirrored into the gateway's .env.
 * A missing token file takes `preferred` (the .env value), so the two never drift apart.
 */
export async function ensureToken(stateDir: string, preferred?: string): Promise<string> {
  const { dir, tokenFile } = sttPaths(stateDir);
  const existing = await readFile(tokenFile, "utf8").catch(() => "");
  if (existing.trim()) {
    return existing.trim();
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const token = preferred ?? randomBytes(32).toString("hex");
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
  // writeFile's mode applies only to a new file: make an existing one private before the secret lands.
  await chmod(envFile, 0o600).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") {
      throw err;
    }
  });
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

/** True when the stop failed only because the service was not installed or not loaded. */
export function alreadyStopped(err: unknown, platform = process.platform): boolean {
  const { stderr = "", code } = err as { stderr?: string; code?: unknown };
  if (/Failed to connect to bus/i.test(stderr)) {
    return false;
  }
  if (platform === "darwin") {
    // launchctl bootout: 3 = no such process, 113 = service not found.
    return code === 3 || code === 113 || /Could not find service|No such process/i.test(stderr);
  }
  return /Unit \S+ (does not exist|not loaded)/i.test(stderr);
}

async function deactivate(): Promise<void> {
  const stop =
    process.platform === "darwin"
      ? run("launchctl", [
          "bootout",
          `gui/${process.getuid?.() ?? 501}/${launchdLabel({ id: SERVICE_ID })}`,
        ])
      : run("systemctl", ["--user", "disable", "--now", `${SERVICE_ID}.service`]);
  await stop.catch((err: unknown) => {
    if (!alreadyStopped(err)) {
      throw err;
    }
  });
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
      const envToken = await readEnvToken(stateDir);
      const token = await ensureToken(stateDir, envToken);
      if (envToken && envToken !== token) {
        throw new Error(
          `${TOKEN_ENV} in ${join(stateDir, ".env")} differs from ${sttPaths(stateDir).tokenFile}; ` +
            "make them the same (or delete one) and run install again",
        );
      }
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
      try {
        await deactivate();
      } catch (err) {
        print(`Could not stop ${SERVICE_ID}; left ${unit.path} in place: ${String(err)}`);
        process.exitCode = 1;
        return;
      }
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
