import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureModel, findModel, SPEECH_MODELS, type SpeechModel } from "./models.ts";

const body = Buffer.from("fake gguf weights");
const model: SpeechModel = {
  id: "test",
  label: "Test",
  url: "https://example.test/model.gguf",
  file: "model.gguf",
  sizeBytes: body.length,
  sha256: createHash("sha256").update(body).digest("hex"),
};
const fetchBody = (bytes: Buffer) =>
  (async () => new Response(new Uint8Array(bytes))) as unknown as typeof fetch;

describe("ensureModel", () => {
  it("downloads, verifies and keeps a model whose hash matches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stt-models-"));
    const path = await ensureModel(model, dir, () => {}, fetchBody(body));
    expect(await readFile(path)).toEqual(body);
    // Second call finds it and does not fetch.
    await ensureModel(model, dir, () => {}, (async () => {
      throw new Error("fetched again");
    }) as unknown as typeof fetch);
  });

  it("replaces a cached file of the right size whose hash differs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stt-models-"));
    await writeFile(join(dir, model.file), Buffer.from("FAKE gguf weights"));
    const path = await ensureModel(model, dir, () => {}, fetchBody(body));
    expect(await readFile(path)).toEqual(body);
  });

  it("refuses and removes a download whose hash differs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stt-models-"));
    const tampered = Buffer.from("FAKE gguf weights");
    await expect(ensureModel(model, dir, () => {}, fetchBody(tampered))).rejects.toThrow(
      /does not match/,
    );
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("catalog", () => {
  it("pins every model by revision and SHA-256", () => {
    for (const m of SPEECH_MODELS) {
      expect(m.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(findModel("parakeet-tdt-0.6b-v3").file).toBe("parakeet-tdt-0.6b-v3-Q8_0.gguf");
    expect(() => findModel("nope")).toThrow(/Unknown model/);
  });
});
