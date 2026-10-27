#!/usr/bin/env node
// Catalog feed for published plugins. The catalog lists only published, verified
// artifacts: every entry pins the npm version and its sha512 integrity, so the
// client can resolve a bare plugin id to exactly one verified spec. Edits to a
// manifest at HEAD do not change the catalog until they are released.
// Commands:
//   entry <pluginDir> <integrity>            build one entry from a plugin dir (stdout)
//   record <entry.json> [--catalog <path>]   upsert an entry (default ./catalog.json)
//   check [--catalog <path>]                 validate the catalog (CI gate)
//   check-package <pluginDir>                validate a plugin dir's publishable rules (release gate)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REQUIRED_FIELDS = ["id", "name", "description", "kind", "npmSpec", "version", "integrity"];
const SHA512_PREFIX = "sha512-";
// Mirrors core's sha512IntegrityToHex (src/infra/npm-integrity.ts): the value
// must start with sha512- and the remainder must base64-decode to exactly
// 64 bytes; a truncated digest would make every client reject the catalog and
// fall back to the bundled snapshot.
export function isValidSha512Integrity(integrity) {
  if (typeof integrity !== "string" || !integrity.startsWith(SHA512_PREFIX)) return false;
  return Buffer.from(integrity.slice(SHA512_PREFIX.length), "base64").length === 64;
}

const USAGE =
  "usage: catalog.mjs entry <pluginDir> <integrity>\n" +
  "       catalog.mjs record <entry.json> [--catalog <path>]\n" +
  "       catalog.mjs check [--catalog <path>]\n" +
  "       catalog.mjs check-package <pluginDir>";

export function deriveCatalogKind(manifest) {
  if (Array.isArray(manifest.channels) && manifest.channels.length > 0) return "channel";
  if (manifest.providers && manifest.providers.webSearch) return "web-search";
  if (manifest.kind === "memory") return "memory";
  return "misc";
}

export function buildEntry(pluginDir, integrity, root = process.cwd()) {
  const manifest = JSON.parse(readFileSync(join(root, pluginDir, "openclaw.plugin.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(root, pluginDir, "package.json"), "utf8"));
  const entry = {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    kind: deriveCatalogKind(manifest),
    npmSpec: pkg.name,
    version: pkg.version,
    integrity,
  };
  if (manifest.minWednesdayVersion !== undefined) entry.minWednesdayVersion = manifest.minWednesdayVersion;
  if (manifest.minHostVersion !== undefined) entry.minHostVersion = manifest.minHostVersion;
  if (manifest.contracts !== undefined) entry.contracts = manifest.contracts;
  return entry;
}

export function sortById(entries) {
  return [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function canonicalize(catalog) {
  return JSON.stringify(catalog, null, 2) + "\n";
}

export function upsertEntry(catalog, entry) {
  const plugins = sortById([...catalog.plugins.filter((e) => e.id !== entry.id), entry]);
  return { ...catalog, plugins };
}

function emptyCatalog() {
  return { version: 1, plugins: [] };
}

// Publishable-package rules shared by `check` (every catalog entry) and
// `check-package` (the tree being released, before npm publish). A publishable
// plugin must be scoped to @wednesdayai/ and, if it declares runtime
// dependencies, ship an npm-shrinkwrap.json: the stage install resolves
// transitive deps live, so digest equality only attests the top-level tarball
// unless the full tree is pinned.
function checkPublishablePackage(pkg, dirPath) {
  const failures = [];
  if (typeof pkg.name === "string" && pkg.name && !pkg.name.startsWith("@wednesdayai/")) {
    failures.push(`package name must be scoped to @wednesdayai/ (got "${pkg.name}")`);
  }
  const deps = pkg.dependencies;
  if (
    pkg.private !== true &&
    deps !== undefined &&
    deps !== null &&
    !Array.isArray(deps) &&
    typeof deps === "object" &&
    Object.keys(deps).length > 0 &&
    !existsSync(join(dirPath, "npm-shrinkwrap.json"))
  ) {
    failures.push("declares dependencies but ships no npm-shrinkwrap.json; publishable plugins must pin the full dependency tree");
  }
  return failures;
}

export function checkCatalog(root, catalogPath) {
  const failures = [];
  const fail = (msg) => failures.push(msg);
  const label = (entry) => `entry "${entry?.id ?? "<none>"}"`;
  const raw = readFileSync(catalogPath, "utf8");
  let catalog;
  try {
    catalog = JSON.parse(raw);
  } catch (e) {
    fail(`catalog.json is not valid JSON: ${e.message}`);
    return failures;
  }
  if (catalog.version !== 1) fail('version must be 1');
  if (!Array.isArray(catalog.plugins)) {
    fail('plugins must be an array');
    return failures;
  }
  const ids = [];
  for (const entry of catalog.plugins) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail("each plugin entry must be an object");
      continue;
    }
    for (const field of REQUIRED_FIELDS) {
      if (typeof entry[field] !== "string" || !entry[field]) fail(`${label(entry)} missing field "${field}"`);
    }
    if (typeof entry.npmSpec === "string" && entry.npmSpec && !entry.npmSpec.startsWith("@wednesdayai/")) {
      fail(`${label(entry)} npmSpec must be scoped to @wednesdayai/ (got "${entry.npmSpec}")`);
    }
    if (typeof entry.integrity === "string" && !isValidSha512Integrity(entry.integrity)) {
      fail(`${label(entry)} integrity must be a sha512 SRI whose payload decodes to 64 bytes (sha512-...)`);
    }
    for (const field of ["minWednesdayVersion", "minHostVersion"]) {
      if (entry[field] !== undefined && (typeof entry[field] !== "string" || !entry[field])) {
        fail(`${label(entry)} ${field} must be a non-empty string when present`);
      }
    }
    if (
      entry.contracts !== undefined &&
      (typeof entry.contracts !== "object" ||
        entry.contracts === null ||
        Array.isArray(entry.contracts) ||
        Object.values(entry.contracts).some((v) => typeof v !== "string" || !v))
    ) {
      fail(`${label(entry)} contracts must be an object of non-empty strings when present`);
    }
    if (typeof entry.id === "string" && entry.id) ids.push(entry.id);
    if (typeof entry.id === "string" && entry.id) {
      const pkgPath = join(root, "plugins", entry.id, "package.json");
      if (!existsSync(pkgPath)) {
        fail(`no plugins/${entry.id} directory`);
      } else {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
          if (pkg.private === true) fail(`${entry.id} is private and must not be listed`);
          for (const failure of checkPublishablePackage(pkg, join(root, "plugins", entry.id))) {
            fail(`${entry.id} ${failure}`);
          }
        } catch (e) {
          fail(`plugins/${entry.id}/package.json is not valid JSON: ${e.message}`);
        }
      }
    }
  }
  for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) {
    fail(`duplicate id "${id}"`);
  }
  const canonical = canonicalize({ ...catalog, plugins: sortById(catalog.plugins) });
  if (raw !== canonical) fail("catalog.json is not in canonical sorted form (record rewrites it)");
  return failures;
}

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--catalog") {
      const value = argv[++i];
      if (!value) return null;
      flags.catalog = value;
    } else if (argv[i].startsWith("--")) {
      return null;
    } else {
      positional.push(argv[i]);
    }
  }
  return { positional, flags };
}

export function run(argv, root = process.cwd()) {
  const parsed = parseArgv(argv);
  if (!parsed) {
    console.error(USAGE);
    return 1;
  }
  const [command, ...rest] = parsed.positional;
  const catalogPath = resolve(root, parsed.flags.catalog ?? "catalog.json");
  if (command === "entry") {
    const [pluginDir, integrity] = rest;
    if (!pluginDir || !integrity) {
      console.error(USAGE);
      return 1;
    }
    process.stdout.write(JSON.stringify(buildEntry(pluginDir, integrity, root), null, 2) + "\n");
    return 0;
  }
  if (command === "record") {
    const [entryPath] = rest;
    if (!entryPath) {
      console.error(USAGE);
      return 1;
    }
    const entry = JSON.parse(readFileSync(entryPath, "utf8"));
    if (typeof entry.id !== "string" || !entry.id) {
      console.error("catalog: entry file has no id");
      return 1;
    }
    let catalog = emptyCatalog();
    if (existsSync(catalogPath)) catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
    writeFileSync(catalogPath, canonicalize(upsertEntry(catalog, entry)));
    console.log(`catalog: recorded ${entry.id} ${entry.version ?? ""}`.trimEnd());
    return 0;
  }
  if (command === "check-package") {
    const [pluginDir] = rest;
    if (!pluginDir) {
      console.error(USAGE);
      return 1;
    }
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(root, pluginDir, "package.json"), "utf8"));
    } catch (e) {
      console.error(`catalog: ${pluginDir}/package.json is not valid JSON: ${e.message}`);
      return 1;
    }
    const failures = checkPublishablePackage(pkg, join(root, pluginDir));
    if (failures.length > 0) {
      for (const failure of failures) console.error(`catalog: ${failure}`);
      return 1;
    }
    console.log("catalog: package OK");
    return 0;
  }
  if (command === "check") {
    const failures = checkCatalog(root, catalogPath);
    if (failures.length > 0) {
      for (const failure of failures) console.error(`catalog: ${failure}`);
      return 1;
    }
    console.log("catalog: OK");
    return 0;
  }
  console.error(USAGE);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(run(process.argv.slice(2)));
}
