import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  alreadyStopped,
  ensureEnvToken,
  ensureToken,
  readEnvToken,
  serviceSpec,
  stableNodePath,
  TOKEN_ENV,
} from "./cli.ts";

describe("ensureToken", () => {
  it("creates a private random token once and then reuses it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "stt-state-"));
    const first = await ensureToken(stateDir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await ensureToken(stateDir)).toBe(first);
    expect((await stat(join(stateDir, "stt", "token"))).mode & 0o777).toBe(0o600);
  });

  it("adopts the .env token when the token file is missing, so the two match", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "stt-state-"));
    await writeFile(join(stateDir, ".env"), `A=1\n${TOKEN_ENV}="fake-env-token"\n`);
    const envToken = await readEnvToken(stateDir);
    expect(envToken).toBe("fake-env-token");
    expect(await ensureToken(stateDir, envToken)).toBe("fake-env-token");
    expect(await ensureToken(stateDir, "other")).toBe("fake-env-token");
  });
});

describe("readEnvToken", () => {
  it("is undefined when .env is missing or lacks the variable", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "stt-state-"));
    expect(await readEnvToken(stateDir)).toBeUndefined();
    await writeFile(join(stateDir, ".env"), "OTHER=1\n");
    expect(await readEnvToken(stateDir)).toBeUndefined();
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

  it("makes an existing world-readable .env private once it holds the token", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "stt-state-"));
    await writeFile(join(stateDir, ".env"), "OTHER=1\n", { mode: 0o644 });
    await ensureEnvToken(stateDir, "abc");
    expect((await stat(join(stateDir, ".env"))).mode & 0o777).toBe(0o600);
  });
});

describe("alreadyStopped", () => {
  it("accepts only 'not installed / not loaded' stop failures", () => {
    expect(
      alreadyStopped({ stderr: "Unit wednesdayai-stt.service does not exist." }, "linux"),
    ).toBe(true);
    expect(alreadyStopped({ stderr: "Failed to connect to bus: No medium found" }, "linux")).toBe(
      false,
    );
    expect(
      alreadyStopped({ stderr: "Failed to connect to bus: No such file or directory" }, "linux"),
    ).toBe(false);
    expect(alreadyStopped(new Error("spawn systemctl ENOENT"), "linux")).toBe(false);
    expect(alreadyStopped({ stderr: "Failed to connect to bus: No such process" }, "linux")).toBe(
      false,
    );
    expect(alreadyStopped({ stderr: "No such process" }, "linux")).toBe(false);
    expect(
      alreadyStopped({ stderr: "Boot-out failed: 3: No such process", code: 3 }, "darwin"),
    ).toBe(true);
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

describe("stableNodePath", () => {
  it("uses Homebrew's link, which survives a Node upgrade, when it exists", async () => {
    const prefix = await mkdtemp(join(tmpdir(), "stt-brew-"));
    const cellar = join(prefix, "Cellar", "node", "26.1.0", "bin", "node");
    expect(stableNodePath(cellar)).toBe(cellar);
    await mkdir(join(prefix, "opt", "node", "bin"), { recursive: true });
    await writeFile(join(prefix, "opt", "node", "bin", "node"), "");
    expect(stableNodePath(cellar)).toBe(join(prefix, "opt", "node", "bin", "node"));
    expect(stableNodePath("/usr/bin/node")).toBe("/usr/bin/node");
  });
});

describe("serviceSpec PATH", () => {
  it("covers Homebrew, because launchd's own PATH hides its ffmpeg", () => {
    const spec = serviceSpec({ host: "h", port: 1, model: "m", memoryMax: "3G" }, "/s");
    expect(spec.env.PATH?.split(":")).toEqual(
      expect.arrayContaining(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]),
    );
  });
});
