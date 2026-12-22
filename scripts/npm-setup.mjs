#!/usr/bin/env node
// One-time npm setup for a new plugin: node scripts/npm-setup.mjs <plugin-id>
// npm trusted publishing is per package and cannot create one, so this publishes a
// placeholder version if the package is missing, then trusts release.yml to publish it.
// Run it signed in to npm; npm asks for two-factor approval itself.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { encodePackageName, registryUrl } from "./npm-registry.mjs";

const REPOSITORY = "ExpansionX/WednesdayAI-plugins";
const ROOT = process.env.NPM_SETUP_ROOT ?? fileURLToPath(new URL("..", import.meta.url));
const WAIT_ATTEMPTS = 40;
const WAIT_MS = 15_000;

function fail(message) {
  console.error(`npm-setup: ${message}`);
  process.exit(1);
}

// `npm trust` needs npm >= 11.15, so never rely on the installed npm. stdio is inherited
// because npm prints its two-factor link and waits for the answer.
function npm(args, cwd = tmpdir()) {
  return spawnSync("npx", ["--yes", "npm@12", ...args], { cwd, stdio: "inherit" }).status === 0;
}

async function packageExists(name) {
  const response = await fetch(`${registryUrl()}/${encodePackageName(name)}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return false;
  if (!response.ok) fail(`the npm registry answered ${response.status}; try again`);
  return true;
}

const id = process.argv[2] ?? "";
if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) fail("usage: node scripts/npm-setup.mjs <plugin-id>");
const manifestPath = join(ROOT, "plugins", id, "package.json");
if (!existsSync(manifestPath)) fail(`plugins/${id}/package.json does not exist`);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const name = `@wednesdayai/${id}`;
if (manifest.name !== name) fail(`plugins/${id} is named ${manifest.name}, expected ${name}`);
if (manifest.private === true) fail(`plugins/${id} is private, so it is never published`);

if (!npm(["whoami"])) fail("sign in first: npm login");

if (!(await packageExists(name))) {
  const dir = mkdtempSync(join(tmpdir(), "npm-setup-"));
  let sent;
  try {
    const placeholder = {
      name,
      version: "0.0.1-bootstrap",
      description: `Placeholder. The first release of ${name} replaces it.`,
      repository: { type: "git", url: `git+https://github.com/${REPOSITORY}.git` },
    };
    writeFileSync(join(dir, "package.json"), JSON.stringify(placeholder, null, 2));
    sent = npm(["publish", "--access", "public", "--tag", "bootstrap"], dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!sent) fail("the placeholder was not published");
  for (let attempt = 1; !(await packageExists(name)); attempt++) {
    if (attempt === WAIT_ATTEMPTS) fail(`npm does not list ${name} yet; run this again later`);
    console.log(`Waiting for npm to list ${name}...`);
    await sleep(WAIT_MS);
  }
}

const trusted = npm([
  "trust",
  "github",
  name,
  "--file",
  "release.yml",
  "--repo",
  REPOSITORY,
  "--env",
  "npm-publish",
  "--allow-publish",
  "--yes",
]);
if (!trusted) {
  npm(["trust", "list", name]);
  fail(
    `npm did not add the trusted publisher. If the list above shows ${REPOSITORY}, release.yml ` +
      "and npm-publish, it is already set up. Otherwise remove the old one with `npm trust revoke`.",
  );
}
console.log(`${name} is ready: merging its release PR publishes it.`);
