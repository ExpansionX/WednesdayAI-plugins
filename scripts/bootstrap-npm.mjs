// One-time npm setup for a new plugin, run by a maintainer logged in to npm.
// npm trusted publishing is set per package and only on a package that exists, so a brand-new
// @wednesdayai/<id> cannot make its first publish from release.yml (E404). This publishes a
// placeholder under the "bootstrap" dist-tag, then trusts release.yml for the package.
// Re-running is safe: each step is skipped when already done.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodePackageName, registryUrl } from "./npm-registry.mjs";

export const TRUST = {
  repository: "ExpansionX/WednesdayAI-plugins",
  file: "release.yml",
  environment: "npm-publish",
};
export const BOOTSTRAP_VERSION = "0.0.1-bootstrap";
export const BOOTSTRAP_TAG = "bootstrap";
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*$/;

export function parseArgs(argv) {
  const dryRun = argv.includes("--dry-run");
  const rest = argv.filter((arg) => arg !== "--dry-run");
  if (rest.length !== 1 || !PLUGIN_ID.test(rest[0])) return null;
  return { id: rest[0], dryRun };
}

export function readPluginPackage(root, id) {
  const path = join(root, "plugins", id, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { error: `cannot read plugins/${id}/package.json (${err.message})` };
  }
  if (pkg.name !== `@wednesdayai/${id}`) {
    return { error: `plugins/${id}/package.json name is ${pkg.name}, expected @wednesdayai/${id}` };
  }
  if (pkg.private === true) return { error: `${pkg.name} is private; only public plugins publish` };
  return { pkg };
}

export function placeholderPackage(pkg) {
  return {
    name: pkg.name,
    version: BOOTSTRAP_VERSION,
    description: `Placeholder that reserves ${pkg.name} for trusted publishing. Install a released version instead.`,
    license: "MIT",
    ...(pkg.repository ? { repository: pkg.repository } : {}),
    publishConfig: { access: "public" },
  };
}

// The trusted publisher list is npm's JSON; match it by values, whatever its exact shape.
export function trustListHasReleaseWorkflow(listJson) {
  let parsed;
  try {
    parsed = JSON.parse(listJson);
  } catch {
    return false;
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.some((entry) => {
    const values = JSON.stringify(entry ?? {});
    return values.includes(TRUST.repository) && values.includes(TRUST.file);
  });
}

export function trustArgs(name, dryRun) {
  return [
    "trust",
    "github",
    name,
    "--repo",
    TRUST.repository,
    "--file",
    TRUST.file,
    "--env",
    TRUST.environment,
    "--allow-publish",
    "--yes",
    ...(dryRun ? ["--dry-run"] : []),
  ];
}

export async function packageExists(name) {
  const response = await fetch(`${registryUrl()}/${encodePackageName(name)}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`registry answered ${response.status} for ${name}`);
  return true;
}

function npm(args, { cwd, capture = false } = {}) {
  const result = spawnSync("npm", args, {
    cwd,
    encoding: "utf8",
    stdio: capture ? ["inherit", "pipe", "pipe"] : "inherit",
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

export async function main(argv, deps = { root: process.cwd(), npm, packageExists }) {
  const args = parseArgs(argv);
  if (!args) {
    console.error("bootstrap-npm: usage: bootstrap-npm.mjs <plugin-id> [--dry-run]");
    return 1;
  }
  const { pkg, error } = readPluginPackage(deps.root, args.id);
  if (error) {
    console.error(`bootstrap-npm: ${error}`);
    return 1;
  }
  const name = pkg.name;
  const mode = args.dryRun ? " (dry run)" : "";

  if (deps.npm(["whoami"], { capture: true }).status !== 0) {
    console.error("bootstrap-npm: not logged in to npm; run `npm login` first");
    return 1;
  }

  const exists = await deps.packageExists(name);
  if (exists) {
    console.log(`bootstrap-npm: ${name} is already on npm; no placeholder needed`);
  } else {
    const dir = mkdtempSync(join(tmpdir(), "bootstrap-npm-"));
    try {
      writeFileSync(
        join(dir, "package.json"),
        `${JSON.stringify(placeholderPackage(pkg), null, 2)}\n`,
      );
      writeFileSync(
        join(dir, "README.md"),
        `# ${name}\n\nPlaceholder. Install a released version.\n`,
      );
      console.log(
        `bootstrap-npm: publishing ${name}@${BOOTSTRAP_VERSION} (tag ${BOOTSTRAP_TAG})${mode}`,
      );
      const publish = deps.npm(
        [
          "publish",
          "--tag",
          BOOTSTRAP_TAG,
          "--access",
          "public",
          ...(args.dryRun ? ["--dry-run"] : []),
        ],
        { cwd: dir },
      );
      if (publish.status !== 0) {
        console.error(`bootstrap-npm: placeholder publish failed for ${name}`);
        return 1;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // A dry run never created the package, so npm has no trust list to read yet.
  if (exists || !args.dryRun) {
    const list = deps.npm(["trust", "list", name, "--json"], { capture: true });
    if (list.status === 0 && trustListHasReleaseWorkflow(list.stdout)) {
      console.log(`bootstrap-npm: ${name} already trusts ${TRUST.repository} ${TRUST.file}; done`);
      return 0;
    }
  }

  console.log(
    `bootstrap-npm: trusting ${TRUST.repository} ${TRUST.file} (env ${TRUST.environment})${mode}`,
  );
  if (deps.npm(trustArgs(name, args.dryRun)).status !== 0) {
    console.error(`bootstrap-npm: npm trust github failed for ${name}`);
    return 1;
  }
  console.log(
    `bootstrap-npm: ${name} is ready${mode}. Merge its release PR, or use "Re-run failed jobs" on a release run that failed for it.`,
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
