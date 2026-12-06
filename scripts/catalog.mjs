#!/usr/bin/env node
// catalog.json lists only published, verified artifacts (ADR 1668 §3). It is written
// by release CI via `catalog.mjs entry <plugin-dir> <sha>` and gated by `catalog.mjs check`.
// The field rules mirror core's isRemoteCatalogEntry (src/plugins/catalog.ts): a single
// invalid entry makes every new client reject the whole feed.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPublishedVersion, sha512IntegrityToHex } from "./npm-registry.mjs";

const ENTRY_KEYS = [
  "id",
  "name",
  "description",
  "kind",
  "npmSpec",
  "version",
  "integrity",
  "minHostVersion",
  "minWednesdayVersion",
  "contracts",
];
const REQUIRED = ENTRY_KEYS.slice(0, 7);
// Copied from core src/plugins/catalog.ts: pinned versions land in install specs and
// temp archive paths, so they must never carry separators or traversal.
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

const CANONICAL_FORM_HINT =
  "catalog.json is not in canonical form (entries sorted by id; keys ordered " +
  `${ENTRY_KEYS.join(", ")}; 2-space JSON with trailing newline)`;

function deriveCatalogKind(manifest) {
  if (Array.isArray(manifest.channels) && manifest.channels.length > 0) return "channel";
  if (manifest.providers && manifest.providers.webSearch) return "web-search";
  if (manifest.kind === "memory") return "memory";
  return "misc";
}

function canonicalEntry(entry) {
  const out = {};
  for (const key of ENTRY_KEYS) {
    const value = entry[key];
    if (value === undefined) continue;
    if (key === "contracts" && value && typeof value === "object" && !Array.isArray(value)) {
      const contracts = {};
      for (const name of Object.keys(value).sort()) contracts[name] = value[name];
      out[key] = contracts;
      continue;
    }
    out[key] = value;
  }
  return out;
}

function byId(a, b) {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function serializeCatalog(plugins) {
  const entries = plugins.map(canonicalEntry).sort(byId);
  return `${JSON.stringify({ version: 1, plugins: entries }, null, 2)}\n`;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function loadPackages(root) {
  const packages = new Map();
  const pluginsDir = join(root, "plugins");
  if (!existsSync(pluginsDir)) return packages;
  const dirs = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
  for (const name of dirs) {
    const absDir = join(pluginsDir, name);
    const pkgPath = join(absDir, "package.json");
    if (!existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = readJson(pkgPath);
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string") continue;
    const manifestPath = join(absDir, "openclaw.plugin.json");
    let manifest = null;
    if (existsSync(manifestPath)) {
      try {
        manifest = readJson(manifestPath);
      } catch {
        manifest = null;
      }
    }
    packages.set(pkg.name, { dir: `plugins/${name}`, absDir, pkg, manifest });
  }
  return packages;
}

const SHA_RE = /^[0-9a-f]{40}$/;

// Reads a file from the tree at <ref> (the released revision), never from the worktree:
// release CI runs on live main, which can be ahead of the release sha.
function readAtRef(root, ref, relPath) {
  return execFileSync("git", ["show", `${ref}:${relPath}`], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function existsAtRef(root, ref, relPath) {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${relPath}`], {
      cwd: root,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

// The trust chain covers the published tarball, not its dependency tree (ADR 1668
// Consequences): a plugin with runtime dependencies (including optional ones) must ship
// a shrinkwrap.
function dependencyBlocker(pkg, hasShrinkwrap) {
  const runtime = [pkg.dependencies, pkg.optionalDependencies];
  if (runtime.every((deps) => Object.keys(deps ?? {}).length === 0)) return null;
  if (hasShrinkwrap) return null;
  return `${pkg.name} declares dependencies but ships no npm-shrinkwrap.json`;
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

// Numeric identifiers are unbounded in semver; BigInt keeps values past 2^53 distinct.
function compareNumeric(a, b) {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// Semver precedence (build metadata ignored); null when either side is not a valid semver.
function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = compareNumeric(ma[i], mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4]?.split(".");
  const pb = mb[4]?.split(".");
  if (!pa || !pb) return pa ? -1 : pb ? 1 : 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) {
      const diff = compareNumeric(pa[i], pb[i]);
      if (diff !== 0) return diff;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1;
    }
  }
  return 0;
}

export function runCheck(root) {
  const errors = [];
  const catalogPath = join(root, "catalog.json");
  let text;
  let catalog;
  try {
    text = readFileSync(catalogPath, "utf8");
    catalog = JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`catalog: cannot read catalog.json: ${message}`);
    return 1;
  }

  const topKeys = catalog && typeof catalog === "object" ? Object.keys(catalog) : [];
  if (
    !catalog ||
    typeof catalog !== "object" ||
    Array.isArray(catalog) ||
    topKeys.length !== 2 ||
    !topKeys.includes("version") ||
    !topKeys.includes("plugins") ||
    catalog.version !== 1 ||
    !Array.isArray(catalog.plugins)
  ) {
    console.error('catalog: catalog.json must be { "version": 1, "plugins": [...] }');
    return 1;
  }

  const packages = loadPackages(root);
  const seen = new Set();

  catalog.plugins.forEach((entry, index) => {
    const label = typeof entry?.id === "string" && entry.id.length > 0 ? entry.id : `#${index}`;
    const fail = (message) => errors.push(`entry "${label}": ${message}`);

    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail("must be an object");
      return;
    }
    for (const key of REQUIRED) {
      if (key === "integrity") continue;
      if (typeof entry[key] !== "string" || entry[key].length === 0) {
        fail(`${key} must be a non-empty string`);
      }
    }
    if (typeof entry.version === "string" && !VERSION_RE.test(entry.version)) {
      fail(`version "${entry.version}" is not a valid version`);
    }
    if (sha512IntegrityToHex(entry.integrity) === null) {
      fail("integrity must be a sha512 SRI (sha512-<base64 of 64 bytes>)");
    }
    for (const key of ["minHostVersion", "minWednesdayVersion"]) {
      if (entry[key] !== undefined && typeof entry[key] !== "string") {
        fail(`${key} must be a string`);
      }
    }
    if (entry.contracts !== undefined) {
      const ok =
        typeof entry.contracts === "object" &&
        entry.contracts !== null &&
        !Array.isArray(entry.contracts) &&
        Object.values(entry.contracts).every((v) => typeof v === "string");
      if (!ok) fail("contracts must be an object of strings");
    }
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.includes(key)) fail(`unknown key "${key}"`);
    }
    if (typeof entry.id === "string") {
      if (seen.has(entry.id)) fail("duplicate id");
      seen.add(entry.id);
    }

    if (typeof entry.npmSpec !== "string" || entry.npmSpec.length === 0) return;
    const found = packages.get(entry.npmSpec);
    if (!found) {
      fail(`${entry.npmSpec} is not a package in plugins/`);
      return;
    }
    if (found.pkg.private === true) {
      fail(`${entry.npmSpec} is a private package and must not be listed`);
    }
    if (found.manifest?.id !== entry.id) {
      fail(`${found.dir}/openclaw.plugin.json id does not match`);
    }
    // Dependency/shrinkwrap rules are enforced for every public package below.
  });

  // A public package that is not catalogued yet is still published by release CI, so the
  // shrinkwrap rule must fail here, not after release-please has already tagged.
  for (const { absDir, pkg } of packages.values()) {
    if (pkg.private === true) continue;
    const blocker = dependencyBlocker(pkg, existsSync(join(absDir, "npm-shrinkwrap.json")));
    if (blocker) errors.push(`package "${pkg.name}": ${blocker}`);
  }

  if (text !== serializeCatalog(catalog.plugins)) {
    errors.push(CANONICAL_FORM_HINT);
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(`catalog: ${error}`);
    return 1;
  }
  const n = catalog.plugins.length;
  console.log(`catalog: OK (${n} ${n === 1 ? "entry" : "entries"})`);
  return 0;
}

async function runEntry(root, args) {
  if (args.length !== 2 || !SHA_RE.test(args[1])) {
    console.error("catalog: usage: catalog.mjs entry <plugin-dir> <40-hex release sha>");
    return 1;
  }
  const [dir, ref] = args;
  let pkg;
  let manifest;
  try {
    pkg = JSON.parse(readAtRef(root, ref, `${dir}/package.json`));
  } catch (err) {
    console.error(`catalog: cannot read ${dir}/package.json at ${ref}: ${err.message}`);
    return 1;
  }
  try {
    manifest = JSON.parse(readAtRef(root, ref, `${dir}/openclaw.plugin.json`));
  } catch (err) {
    console.error(`catalog: cannot read ${dir}/openclaw.plugin.json at ${ref}: ${err.message}`);
    return 1;
  }
  if (pkg.private === true) {
    console.error(`catalog: ${pkg.name} is a private package`);
    return 1;
  }
  const blocker = dependencyBlocker(pkg, existsAtRef(root, ref, `${dir}/npm-shrinkwrap.json`));
  if (blocker) {
    console.error(`catalog: ${blocker}`);
    return 1;
  }

  const published = await fetchPublishedVersion({ name: pkg.name, version: pkg.version });
  if (!published.ok) {
    console.error(`catalog: ${published.error}`);
    return 1;
  }

  const entry = {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    kind: deriveCatalogKind(manifest),
    npmSpec: pkg.name,
    version: pkg.version,
    integrity: published.integrity,
  };
  // Compatibility fields mirror the manifest names so a publisher copies them
  // verbatim (ADR 1668 §6).
  for (const key of ["minHostVersion", "minWednesdayVersion", "contracts"]) {
    if (manifest[key] !== undefined) entry[key] = manifest[key];
  }

  const catalogPath = join(root, "catalog.json");
  let catalog;
  try {
    catalog = readJson(catalogPath);
  } catch (err) {
    console.error(`catalog: cannot read catalog.json: ${err.message}`);
    return 1;
  }
  const plugins = Array.isArray(catalog.plugins) ? [...catalog.plugins] : [];
  const index = plugins.findIndex((e) => e?.id === entry.id);
  if (index >= 0) {
    // A retried catalog job from an older release must not replace a newer pin: skip it
    // (exit 0, catalog untouched) so the write-back loop still pins the other releases.
    // Fail closed: an unparseable version is refused unless it is the same string (a retry).
    const pinned = plugins[index].version;
    if (pinned !== entry.version) {
      const order = typeof pinned === "string" ? compareSemver(pinned, entry.version) : null;
      if (order === null) {
        console.error(
          `catalog: ${entry.id} is pinned at an incomparable version ${pinned}; refusing to replace it with ${entry.version}`,
        );
        return 1;
      }
      if (order > 0) {
        console.error(
          `catalog: ${entry.id} is already pinned at newer version ${pinned}; leaving it (release ${entry.version} is older)`,
        );
        console.log(`${entry.id} ${pinned}`);
        return 0;
      }
    }
    plugins[index] = entry;
  } else plugins.push(entry);

  writeFileSync(catalogPath, serializeCatalog(plugins));
  console.log(`${entry.id} ${entry.version}`);
  return 0;
}

function runMatrix(root, args) {
  if (args.length !== 2) {
    console.error("catalog: usage: catalog.mjs matrix <paths-json> <outputs-json>");
    return 1;
  }
  let paths;
  try {
    paths = JSON.parse(args[0]);
  } catch {
    console.error("catalog: matrix expects a JSON array of paths");
    return 1;
  }
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) {
    console.error("catalog: matrix expects a JSON array of paths");
    return 1;
  }
  let outputs;
  try {
    outputs = JSON.parse(args[1]);
  } catch {
    console.error("catalog: matrix expects the release-please outputs JSON object");
    return 1;
  }
  if (typeof outputs !== "object" || outputs === null || Array.isArray(outputs)) {
    console.error("catalog: matrix expects the release-please outputs JSON object");
    return 1;
  }
  const matrix = [];
  for (const path of paths) {
    // release-please tags against live main, which can be newer than the push that
    // started this run; publishing and pinning must use the tagged sha, not github.sha.
    const sha = outputs[`${path}--sha`];
    if (typeof sha !== "string" || !SHA_RE.test(sha)) {
      console.error(
        `catalog: release-please outputs carry no valid sha for ${path} (expected "${path}--sha")`,
      );
      return 1;
    }
    let pkg;
    try {
      pkg = JSON.parse(readAtRef(root, sha, `${path}/package.json`));
    } catch (err) {
      console.error(`catalog: cannot read ${path}/package.json at ${sha}: ${err.message}`);
      return 1;
    }
    if (pkg.private === true) continue;
    const blocker = dependencyBlocker(pkg, existsAtRef(root, sha, `${path}/npm-shrinkwrap.json`));
    if (blocker) {
      console.error(`catalog: ${blocker}`);
      return 1;
    }
    matrix.push({ path, ref: sha });
  }
  console.log(JSON.stringify(matrix));
  return 0;
}

async function main(argv) {
  const root = process.cwd();
  const [command, ...args] = argv;
  if (command === "check") return runCheck(root);
  if (command === "entry") return runEntry(root, args);
  if (command === "matrix") return runMatrix(root, args);
  console.error(
    "catalog: usage: catalog.mjs check | entry <plugin-dir> <sha> | matrix <paths-json> <outputs-json>",
  );
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
