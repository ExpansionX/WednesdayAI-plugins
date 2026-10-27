import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const catalogScript = join(dirname(fileURLToPath(import.meta.url)), "catalog.mjs");

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "wai-catalog-test-"));
}

function writePlugin(root, id, { manifest = {}, private: isPrivate = false, version = "1.2.3", dependencies, npmName } = {}) {
  const dir = join(root, "plugins", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "openclaw.plugin.json"),
    JSON.stringify({ id, name: `${id} name`, description: `${id} description`, ...manifest }, null, 2) + "\n",
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: npmName ?? `@wednesdayai/${id}`, version, private: isPrivate, ...(dependencies ? { dependencies } : {}) }, null, 2) + "\n",
  );
}

function writeCatalog(root, catalog) {
  writeFileSync(join(root, "catalog.json"), JSON.stringify(catalog, null, 2) + "\n");
}

function entryFor(id, overrides = {}) {
  return {
    id,
    name: `${id} name`,
    description: `${id} description`,
    kind: "misc",
    npmSpec: `@wednesdayai/${id}`,
    version: "1.0.0",
    integrity: "sha512-hvnnWZq6eqgJ0Qua/Te1qAMz44cv+QaQW/9zw0YxquIyOdw6qBiBnv57hSyGFl2PD7uxTqaVwZ85fRD7v/+trw==",
    ...overrides,
  };
}

function writeEntryFile(root, name, entry) {
  writeFileSync(join(root, name), JSON.stringify(entry, null, 2) + "\n");
}

function runScript(root, args) {
  return spawnSync("node", [catalogScript, ...args], { cwd: root, encoding: "utf8" });
}

test("entry copies compatibility fields from the manifest", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "myplugin", {
      manifest: {
        minWednesdayVersion: ">=0.5.0",
        minHostVersion: "2026.3.2",
        contracts: { sdk: "1.0", plugin: "1.0" },
      },
    });
    const res = runScript(root, ["entry", "plugins/myplugin", "sha512-AAA="]);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), {
      id: "myplugin",
      name: "myplugin name",
      description: "myplugin description",
      kind: "misc",
      npmSpec: "@wednesdayai/myplugin",
      version: "1.2.3",
      integrity: "sha512-AAA=",
      minWednesdayVersion: ">=0.5.0",
      minHostVersion: "2026.3.2",
      contracts: { sdk: "1.0", plugin: "1.0" },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("entry derives the kind and omits absent compatibility fields", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "searchy", { manifest: { providers: { webSearch: true } } });
    const res = runScript(root, ["entry", "plugins/searchy", "sha512-AAA="]);
    assert.equal(res.status, 0, res.stderr);
    const entry = JSON.parse(res.stdout);
    assert.equal(entry.kind, "web-search");
    assert.ok(!("minWednesdayVersion" in entry));
    assert.ok(!("minHostVersion" in entry));
    assert.ok(!("contracts" in entry));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record upserts by id and writes canonical sorted form", () => {
  const root = tempRoot();
  try {
    writeCatalog(root, { version: 1, plugins: [entryFor("beta"), entryFor("alpha")] });
    writeEntryFile(root, "entry.json", entryFor("beta", { version: "2.0.0" }));
    let res = runScript(root, ["record", "entry.json"]);
    assert.equal(res.status, 0, res.stderr);
    let catalog = JSON.parse(readFileSync(join(root, "catalog.json"), "utf8"));
    assert.deepEqual(catalog.plugins.map((e) => e.id), ["alpha", "beta"]);
    assert.equal(catalog.plugins[1].version, "2.0.0");

    writeEntryFile(root, "entry.json", entryFor("gamma"));
    res = runScript(root, ["record", "entry.json"]);
    assert.equal(res.status, 0, res.stderr);
    catalog = JSON.parse(readFileSync(join(root, "catalog.json"), "utf8"));
    assert.deepEqual(catalog.plugins.map((e) => e.id), ["alpha", "beta", "gamma"]);
    const raw = readFileSync(join(root, "catalog.json"), "utf8");
    assert.equal(raw, JSON.stringify(catalog, null, 2) + "\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record targets an explicit catalog path with --catalog", () => {
  const root = tempRoot();
  try {
    writeEntryFile(root, "entry.json", entryFor("alpha"));
    const res = runScript(root, ["record", "entry.json", "--catalog", "other-catalog.json"]);
    assert.equal(res.status, 0, res.stderr);
    const catalog = JSON.parse(readFileSync(join(root, "other-catalog.json"), "utf8"));
    assert.deepEqual(catalog.plugins.map((e) => e.id), ["alpha"]);
    assert.ok(!existsNoThrow(join(root, "catalog.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record and check accept an absolute --catalog path", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", {});
    const outCatalog = join(mkdtempSync(join(tmpdir(), "wai-catalog-abs-")), "catalog.json");
    writeEntryFile(root, "entry.json", entryFor("alpha"));
    let res = runScript(root, ["record", "entry.json", "--catalog", outCatalog]);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(readFileSync(outCatalog, "utf8")).plugins.map((e) => e.id), ["alpha"]);
    res = runScript(root, ["check", "--catalog", outCatalog]);
    assert.equal(res.status, 0, res.stderr);
    rmSync(dirname(outCatalog), { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function existsNoThrow(path) {
  try {
    readFileSync(path, "utf8");
    return true;
  } catch {
    return false;
  }
}

test("check fails on a private plugin id", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "example", { private: true });
    writeCatalog(root, { version: 1, plugins: [entryFor("example")] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /private/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check fails on a missing or non-sha512 integrity", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", {});
    writeCatalog(root, { version: 1, plugins: [{ ...entryFor("alpha"), integrity: undefined }] });
    let res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /integrity/);

    writeCatalog(root, { version: 1, plugins: [{ ...entryFor("alpha"), integrity: "sha256-abc" }] });
    res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /sha512/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check fails on non-canonical order", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", {});
    writePlugin(root, "beta", {});
    writeCatalog(root, { version: 1, plugins: [entryFor("beta"), entryFor("alpha")] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /canonical/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check passes on a pinned catalog with a published plugin", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "brave-search", { private: false, version: "1.0.0" });
    writeCatalog(root, { version: 1, plugins: [entryFor("brave-search")] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check fails on a publishable plugin with dependencies but no npm-shrinkwrap.json", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", { private: false, dependencies: { "left-pad": "^1.3.0" } });
    writeCatalog(root, { version: 1, plugins: [entryFor("alpha")] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /npm-shrinkwrap\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check passes a publishable plugin with dependencies that ships npm-shrinkwrap.json", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", { private: false, dependencies: { "left-pad": "^1.3.0" } });
    writeFileSync(join(root, "plugins", "alpha", "npm-shrinkwrap.json"), JSON.stringify({ name: "@wednesdayai/alpha", version: "1.2.3", lockfileVersion: 3 }, null, 2) + "\n");
    writeCatalog(root, { version: 1, plugins: [entryFor("alpha")] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check ignores empty dependencies objects without a shrinkwrap", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", { private: false, dependencies: {} });
    writeCatalog(root, { version: 1, plugins: [entryFor("alpha")] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check fails on an unscoped npmSpec", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", {});
    writeCatalog(root, { version: 1, plugins: [{ ...entryFor("alpha"), npmSpec: "alpha" }] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /@wednesdayai\//);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const REAL_BRAVE_SEARCH_INTEGRITY =
  "sha512-hvnnWZq6eqgJ0Qua/Te1qAMz44cv+QaQW/9zw0YxquIyOdw6qBiBnv57hSyGFl2PD7uxTqaVwZ85fRD7v/+trw==";

test("check fails on a truncated sha512 integrity", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", {});
    writeCatalog(root, { version: 1, plugins: [{ ...entryFor("alpha"), integrity: "sha512-abc" }] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /sha512/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check fails on a 63-byte sha512 integrity", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", {});
    writeCatalog(root, { version: 1, plugins: [{ ...entryFor("alpha"), integrity: `sha512-${"A".repeat(84)}` }] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /sha512/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check accepts the real brave-search 1.0.0 integrity", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "brave-search", { private: false, version: "1.0.0" });
    writeCatalog(root, { version: 1, plugins: [{ ...entryFor("brave-search"), integrity: REAL_BRAVE_SEARCH_INTEGRITY }] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check fails on a full-length non-sha512 SRI", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", {});
    writeCatalog(root, { version: 1, plugins: [{ ...entryFor("alpha"), integrity: `sha256-${"A".repeat(43)}=` }] });
    const res = runScript(root, ["check"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /sha512/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check-package passes for a publishable plugin with no dependencies", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "brave-search", { private: false });
    const res = runScript(root, ["check-package", "plugins/brave-search"]);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check-package fails on an unscoped package name", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", { npmName: "alpha" });
    const res = runScript(root, ["check-package", "plugins/alpha"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /@wednesdayai\//);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check-package fails on declared dependencies without npm-shrinkwrap.json", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", { dependencies: { "left-pad": "^1.3.0" } });
    const res = runScript(root, ["check-package", "plugins/alpha"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /npm-shrinkwrap\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check-package passes when dependencies are pinned by npm-shrinkwrap.json", () => {
  const root = tempRoot();
  try {
    writePlugin(root, "alpha", { dependencies: { "left-pad": "^1.3.0" } });
    writeFileSync(join(root, "plugins", "alpha", "npm-shrinkwrap.json"), JSON.stringify({ name: "@wednesdayai/alpha", version: "1.2.3", lockfileVersion: 3 }, null, 2) + "\n");
    const res = runScript(root, ["check-package", "plugins/alpha"]);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
