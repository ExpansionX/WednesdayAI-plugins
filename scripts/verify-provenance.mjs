#!/usr/bin/env node
// Verifies that npm generated a Sigstore provenance bundle for the just-published
// version and that gh can verify it against this repo's release workflow identity.
// Runs in the release workflow after npm publish; every missing piece exits
// non-zero so the catalog write-back only records verified artifacts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PLUGIN_REPO = "ExpansionX/WednesdayAI-plugins";
export const PLUGIN_CERT_IDENTITY =
  "https://github.com/ExpansionX/WednesdayAI-plugins/.github/workflows/release.yml@refs/heads/main";
export const SLSA_PROVENANCE_PREDICATE = "https://slsa.dev/provenance/v1";

export function parseArgs(argv) {
  const [name, version] = argv ?? [];
  if (!name || !version) return null;
  return { name, version };
}

function defaultRun(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8" });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}): ${detail}`);
  }
  return res.stdout;
}

// Blocking sleep: no timer wheel churn in a short-lived CI step.
function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultNpmView(spec) {
  return JSON.parse(defaultRun("npm", ["view", spec, "--json"]));
}

export async function verifyProvenance(opts) {
  const {
    name,
    version,
    repo,
    certIdentity,
    npmView = defaultNpmView,
    fetchImpl = fetch,
    run = defaultRun,
    sleep = defaultSleep,
    attempts = 10,
    retryDelayMs = 15_000,
    log = console.log,
  } = opts;
  const spec = `${name}@${version}`;
  let meta = null;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      meta = npmView(spec);
      break;
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        log(`verify-provenance: npm view not ready (attempt ${attempt}/${attempts}), retrying in ${retryDelayMs / 1000}s`);
        sleep(retryDelayMs);
      }
    }
  }
  if (!meta) {
    throw new Error(`npm view ${spec} did not succeed after ${attempts} attempts: ${lastError?.message ?? "unknown error"}`);
  }
  const attestationsUrl = meta?.dist?.attestations?.url;
  if (!attestationsUrl) {
    throw new Error(`${spec} was published without an npm provenance attestations URL; trusted publishing did not generate provenance`);
  }
  const res = await fetchImpl(attestationsUrl);
  if (!res.ok) throw new Error(`attestations fetch failed (${res.status})`);
  const body = await res.json();
  const slsa = (body?.attestations ?? []).find((a) => a.predicateType === SLSA_PROVENANCE_PREDICATE);
  if (!slsa?.bundle) throw new Error(`no SLSA provenance attestation published for ${spec}`);

  const dir = mkdtempSync(join(tmpdir(), "wai-verify-provenance-"));
  try {
    const bundlePath = join(dir, "provenance.sigstore.json");
    writeFileSync(bundlePath, JSON.stringify(slsa.bundle, null, 2) + "\n");
    run("npm", ["pack", spec, "--pack-destination", dir]);
    const tarballs = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
    if (tarballs.length !== 1) {
      throw new Error(`expected exactly one tarball from npm pack, found ${tarballs.length}`);
    }
    const tgzPath = join(dir, tarballs[0]);
    run("gh", [
      "attestation", "verify", tgzPath,
      "--bundle", bundlePath,
      "--digest-alg", "sha512",
      "--repo", repo,
      "--cert-identity", certIdentity,
    ]);
    return { tgzPath, bundlePath };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.error("usage: node scripts/verify-provenance.mjs <name> <version>");
    return 1;
  }
  await verifyProvenance({ ...args, repo: PLUGIN_REPO, certIdentity: PLUGIN_CERT_IDENTITY });
  console.log(`verify-provenance: OK (${args.name}@${args.version})`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`verify-provenance: ${err.message}`);
      process.exit(1);
    },
  );
}
