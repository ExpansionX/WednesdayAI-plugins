import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, verifyProvenance } from "./verify-provenance.mjs";

const SLSA = "https://slsa.dev/provenance/v1";

test("parseArgs requires a name and a version", () => {
  assert.equal(parseArgs([]), null);
  assert.equal(parseArgs(["name-only"]), null);
  assert.deepEqual(parseArgs(["@wednesdayai/brave-search", "1.0.2"]), {
    name: "@wednesdayai/brave-search",
    version: "1.0.2",
  });
});

test("npm view retries ten times, then fails closed", async () => {
  let calls = 0;
  const sleeps = [];
  await assert.rejects(
    verifyProvenance({
      name: "@wednesdayai/brave-search",
      version: "1.0.2",
      repo: "ExpansionX/WednesdayAI-plugins",
      certIdentity: "https://example/cert",
      npmView: () => {
        calls++;
        throw new Error("404 not found");
      },
      fetchImpl: () => {
        throw new Error("should not fetch");
      },
      run: () => {
        throw new Error("should not run");
      },
      sleep: (ms) => sleeps.push(ms),
    }),
    /npm view @wednesdayai\/brave-search@1\.0\.2 did not succeed after 10 attempts/,
  );
  assert.equal(calls, 10);
  assert.deepEqual(sleeps, [15000, 15000, 15000, 15000, 15000, 15000, 15000, 15000, 15000]);
});

test("fails when npm metadata has no attestations URL", async () => {
  await assert.rejects(
    verifyProvenance({
      name: "n",
      version: "1.0.0",
      repo: "r",
      certIdentity: "c",
      npmView: () => ({ dist: {} }),
      fetchImpl: () => {
        throw new Error("should not fetch");
      },
      run: () => "",
      sleep: () => {},
    }),
    /published without an npm provenance attestations URL/,
  );
});

test("fails when the registry serves no SLSA provenance attestation", async () => {
  await assert.rejects(
    verifyProvenance({
      name: "n",
      version: "1.0.0",
      repo: "r",
      certIdentity: "c",
      npmView: () => ({ dist: { attestations: { url: "https://registry.example/att" } } }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ attestations: [{ predicateType: "https://example/other", bundle: {} }] }),
      }),
      run: () => "",
      sleep: () => {},
    }),
    /no SLSA provenance attestation published for n@1\.0\.0/,
  );
});

test("fails on a non-OK attestations response", async () => {
  await assert.rejects(
    verifyProvenance({
      name: "n",
      version: "1.0.0",
      repo: "r",
      certIdentity: "c",
      npmView: () => ({ dist: { attestations: { url: "https://registry.example/att" } } }),
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      run: () => "",
      sleep: () => {},
    }),
    /attestations fetch failed \(500\)/,
  );
});

test("writes the bundle, packs the tarball and calls gh with the pinned identity", async () => {
  const calls = [];
  let bundleWritten = null;
  const run = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "npm" && args[0] === "pack") {
      const dest = args[args.indexOf("--pack-destination") + 1];
      writeFileSync(join(dest, "n-1.0.0.tgz"), "fake tgz bytes");
    }
    if (cmd === "gh") {
      bundleWritten = readFileSync(args[4], "utf8");
    }
    return "";
  };
  const urls = [];
  await verifyProvenance({
    name: "n",
    version: "1.0.0",
    repo: "ExpansionX/WednesdayAI-plugins",
    certIdentity: "https://github.com/ExpansionX/WednesdayAI-plugins/.github/workflows/release.yml@refs/heads/main",
    npmView: () => ({ dist: { attestations: { url: "https://registry.example/att" } } }),
    fetchImpl: async (url) => {
      urls.push(url);
      return {
        ok: true,
        json: async () => ({ attestations: [{ predicateType: SLSA, bundle: { mediaType: "test" } }] }),
      };
    },
    run,
    sleep: () => {},
  });
  assert.deepEqual(urls, ["https://registry.example/att"]);
  assert.deepEqual(JSON.parse(bundleWritten), { mediaType: "test" });
  const packCall = calls.find(([cmd]) => cmd === "npm");
  assert.equal(packCall[1][0], "pack");
  assert.equal(packCall[1][1], "n@1.0.0");
  assert.equal(packCall[1][2], "--pack-destination");
  const ghCall = calls.find(([cmd]) => cmd === "gh");
  assert.equal(ghCall[1][0], "attestation");
  assert.equal(ghCall[1][1], "verify");
  assert.ok(ghCall[1][2].endsWith("n-1.0.0.tgz"));
  assert.equal(ghCall[1][3], "--bundle");
  assert.ok(ghCall[1][4].endsWith(".sigstore.json"));
  assert.deepEqual(ghCall[1].slice(5), [
    "--digest-alg",
    "sha512",
    "--repo",
    "ExpansionX/WednesdayAI-plugins",
    "--cert-identity",
    "https://github.com/ExpansionX/WednesdayAI-plugins/.github/workflows/release.yml@refs/heads/main",
  ]);
});

test("fails when npm pack produces no tarball", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wai-vp-test-"));
  rmSync(dir, { recursive: true, force: true });
  await assert.rejects(
    verifyProvenance({
      name: "n",
      version: "1.0.0",
      repo: "r",
      certIdentity: "c",
      npmView: () => ({ dist: { attestations: { url: "https://registry.example/att" } } }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ attestations: [{ predicateType: SLSA, bundle: {} }] }),
      }),
      run: () => "",
      sleep: () => {},
    }),
    /expected exactly one tarball/,
  );
});
