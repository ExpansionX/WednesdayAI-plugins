import { homedir } from "node:os";
import { join } from "node:path";

/**
 * One out-of-process plugin service, as data. Shaped like the runtime-split plan's manifest
 * `services[]` entry, so core can later generate the unit from the manifest instead.
 */
export type ServiceSpec = {
  /** Unit name stem: systemd `<id>.service`, launchd label `ai.<id with dots>`. */
  id: string;
  description: string;
  /** argv, absolute paths. */
  command: readonly string[];
  env: Readonly<Record<string, string>>;
  /** systemd MemoryMax, e.g. "3G". launchd has no equivalent. */
  memoryMax: string;
  logFile: string;
};

export type UnitFile = { path: string; content: string };

function systemdQuote(arg: string): string {
  // systemd expands %-specifiers even inside quotes; %% is a literal percent sign.
  const literal = arg.replace(/%/g, "%%");
  return /^[\w@%+=:,./-]+$/.test(literal) ? literal : `"${literal.replace(/(["\\])/g, "\\$1")}"`;
}

export function systemdUnit(spec: ServiceSpec, home = homedir()): UnitFile {
  const env = Object.entries(spec.env).map(
    ([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`,
  );
  const content = [
    "[Unit]",
    `Description=${spec.description}`,
    "After=network.target",
    "",
    "[Service]",
    `ExecStart=${spec.command.map(systemdQuote).join(" ")}`,
    ...env,
    "Restart=on-failure",
    "RestartSec=5",
    `MemoryMax=${spec.memoryMax}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return { path: join(home, ".config", "systemd", "user", `${spec.id}.service`), content };
}

export function launchdLabel(spec: Pick<ServiceSpec, "id">): string {
  return `ai.${spec.id.replace(/-/g, ".")}`;
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function launchdPlist(spec: ServiceSpec, home = homedir()): UnitFile {
  const label = launchdLabel(spec);
  const strings = (items: readonly string[]) => items.map((s) => `    <string>${xml(s)}</string>`);
  const env = Object.entries(spec.env).flatMap(([key, value]) => [
    `    <key>${xml(key)}</key>`,
    `    <string>${xml(value)}</string>`,
  ]);
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${label}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...strings(spec.command),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...env,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    // Restart on a crash or a failed model load (non-zero exit), not after a clean stop.
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>5</integer>",
    "  <key>StandardOutPath</key>",
    `  <string>${xml(spec.logFile)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xml(spec.logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
  return { path: join(home, "Library", "LaunchAgents", `${label}.plist`), content };
}
