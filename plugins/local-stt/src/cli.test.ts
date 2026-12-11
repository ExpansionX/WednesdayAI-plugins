import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureEnvToken, ensureToken, serviceSpec, TOKEN_ENV } from "./cli.ts";

describe("ensureToken", () => {
  it("creates a private random token once and then reuses it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "stt-state-"));
    const first = await ensureToken(stateDir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await ensureToken(stateDir)).toBe(first);
    expect((await stat(join(stateDir, "stt", "token"))).mode & 0o777).toBe(0o600);
  });
});

describe("ensureEnvToken", () => {
  it("appends the token to .env, keeping what is there, and never twice", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "stt-state-"));
    await writeFile(join(stateDir, ".env"), "OTHER=1");
    expect(await ensureEnvToken(stateDir, "abc")).toBe(true);
    expect(await ensureEnvToken(stateDir, "def")).toBe(false);
    expect(await readFile(join(stateDir, ".env"), "utf8")).toBe(`OTHER=1\n${TOKEN_ENV}=abc\n`);
  });
});

describe("serviceSpec", () => {
  it("runs the service with this Node on the plugin's own main.ts", () => {
    const spec = serviceSpec(
      { host: "127.0.0.1", port: 8178, model: "parakeet-tdt-0.6b-v3", memoryMax: "3G" },
      "/s",
    );
    expect(spec.command[0]).toBe(process.execPath);
    expect(spec.command[1]).toMatch(/local-stt\/service\/main\.ts$/);
    expect(spec.command.slice(2)).toEqual([
      "--host",
      "127.0.0.1",
      "--port",
      "8178",
      "--model",
      "parakeet-tdt-0.6b-v3",
      "--state-dir",
      "/s",
    ]);
  });
});
