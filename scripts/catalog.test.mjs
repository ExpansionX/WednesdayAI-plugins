import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CATALOG = fileURLToPath(new URL("./catalog.mjs", import.meta.url));

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function run(cwd, args, env) {
  return execFileAsync(process.execPath, [CATALOG, ...args], {
    cwd,
    env: env ?? process.env,
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (err) => ({ code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" }),
  );
}

function sri(text) {
  return `sha512-${createHash("sha512").update(text).digest("base64")}`;
}

function validEntry(id, overrides = {}) {
  return {
    id,
    name: id,
    description: "d",
    kind: "misc",
    npmSpec: `@wednesdayai/${id}`,
    version: "1.0.0",
    integrity: sri(id),
    ...overrides,
  };
}

function plugin(id, pkgOverrides = {}, extra = {}) {
  return {
    dir: id,
    pkg: { name: `@wednesdayai/${id}`, version: "1.0.0", private: false, ...pkgOverrides },
    manifest: { id, name: id, description: "d", ...extra.manifest },
    files: extra.files ?? {},
  };
}

function writePlugins(dir, plugins) {
  for (const p of plugins) {
    const pdir = join(dir, "plugins", p.dir);
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, "package.json"), `${JSON.stringify(p.pkg, null, 2)}\n`);
    if (p.manifest) {
      writeFileSync(join(pdir, "openclaw.plugin.json"), `${JSON.stringify(p.manifest, null, 2)}\n`);
    }
    for (const [name, content] of Object.entries(p.files ?? {})) {
      writeFileSync(join(pdir, name), content);
    }
  }
}

function makeRepo({ catalog, plugins = [] }) {
  const dir = mkdtempSync(join(tmpdir(), "wai-catalog-test-"));
  tempDirs.push(dir);
  if (catalog !== undefined) {
    const text = typeof catalog === "string" ? catalog : `${JSON.stringify(catalog, null, 2)}\n`;
    writeFileSync(join(dir, "catalog.json"), text);
  }
  writePlugins(dir, plugins);
  return dir;
}

// Commits the fixture tree and returns the 40-hex sha (the "release sha" under test).
function commitAll(dir) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: dir, env, encoding: "utf8" },
    );
  if (!existsSync(join(dir, ".git"))) git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return git("rev-parse", "HEAD").trim();
}

async function startRegistry(integrityByPath) {
  const server = createServer((req, res) => {
    const integrity = integrityByPath[req.url];
    if (integrity === undefined) {
      res.writeHead(404).end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ dist: { integrity, tarball: "http://unused" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

function readCatalog(dir) {
  return JSON.parse(readFileSync(join(dir, "catalog.json"), "utf8"));
}

describe("catalog.mjs check", () => {
  it("accepts a canonical catalog of published public plugins", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha"), validEntry("beta")] },
      plugins: [plugin("alpha"), plugin("beta")],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /catalog: OK \(2 entries\)/);
  });

  it("rejects an entry with no integrity", async () => {
    const entry = validEntry("alpha");
    delete entry.integrity;
    const dir = makeRepo({
      catalog: { version: 1, plugins: [entry] },
      plugins: [plugin("alpha")],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /entry "alpha": integrity must be a sha512 SRI/);
  });

  it("rejects a sha256 integrity", async () => {
    const sha256 = `sha256-${createHash("sha256").update("alpha").digest("base64")}`;
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha", { integrity: sha256 })] },
      plugins: [plugin("alpha")],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /entry "alpha": integrity must be a sha512 SRI/);
  });

  it("rejects a private package", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha", { private: true })],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /is a private package and must not be listed/);
  });

  it("rejects entries that are not sorted by id", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("beta"), validEntry("alpha")] },
      plugins: [plugin("alpha"), plugin("beta")],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /not in canonical form/);
  });

  it("rejects entry keys in non-canonical order", async () => {
    const entry = validEntry("alpha");
    const reordered = { name: entry.name, id: entry.id, ...entry };
    const raw = `${JSON.stringify({ version: 1, plugins: [reordered] }, null, 2)}\n`;
    const dir = makeRepo({ catalog: raw, plugins: [plugin("alpha")] });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /not in canonical form/);
  });

  it("refuses dependencies without a shrinkwrap and accepts them with one", async () => {
    const withoutShrinkwrap = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha", { dependencies: { "left-pad": "1.3.0" } })],
    });
    const bad = await run(withoutShrinkwrap, ["check"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /declares dependencies but ships no npm-shrinkwrap\.json/);

    const withShrinkwrap = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [
        plugin(
          "alpha",
          { dependencies: { "left-pad": "1.3.0" } },
          { files: { "npm-shrinkwrap.json": "{}\n" } },
        ),
      ],
    });
    const good = await run(withShrinkwrap, ["check"]);
    assert.equal(good.code, 0, good.stderr);
  });

  it("rejects an entry with no matching package", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("ghost")] },
      plugins: [],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /is not a package in plugins\//);
  });
});

describe("catalog.mjs entry", () => {
  it("pins the published version and integrity in place", async () => {
    const integrity = sri("alpha-1.1.0");
    const server = createServer((req, res) => {
      if (req.url === "/@wednesdayai%2falpha/1.1.0") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            name: "@wednesdayai/alpha",
            version: "1.1.0",
            dist: { integrity, tarball: "http://unused" },
          }),
        );
        return;
      }
      res.writeHead(404).end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const dir = makeRepo({
        catalog: { version: 1, plugins: [validEntry("alpha"), validEntry("beta")] },
        plugins: [
          plugin("alpha", { version: "1.1.0" }, { manifest: { providers: { webSearch: true } } }),
          plugin("beta"),
        ],
      });
      const ref = commitAll(dir);
      const res = await run(dir, ["entry", "plugins/alpha", ref], {
        ...process.env,
        NPM_REGISTRY_URL: `http://127.0.0.1:${port}`,
      });
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout, "alpha 1.1.0\n");

      const catalog = readCatalog(dir);
      assert.equal(catalog.plugins.length, 2);
      assert.deepEqual(
        catalog.plugins.map((e) => e.id),
        ["alpha", "beta"],
      );
      assert.equal(catalog.plugins[0].version, "1.1.0");
      assert.equal(catalog.plugins[0].integrity, integrity);
      assert.equal(catalog.plugins[0].kind, "web-search");
      assert.deepEqual(catalog.plugins[1], validEntry("beta"));

      const recheck = await run(dir, ["check"]);
      assert.equal(recheck.code, 0, recheck.stderr);
    } finally {
      server.close();
    }
  });

  it("refuses a private package and leaves the catalog untouched", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha"), plugin("secret", { private: true })],
    });
    const before = readFileSync(join(dir, "catalog.json"), "utf8");
    const ref = commitAll(dir);
    const res = await run(dir, ["entry", "plugins/secret", ref]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /is a private package/);
    assert.equal(readFileSync(join(dir, "catalog.json"), "utf8"), before);
  });
});

describe("catalog.mjs matrix", () => {
  it("emits {path, ref} rows for publishable paths and drops private ones", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha"), plugin("secret", { private: true })],
    });
    const ref = commitAll(dir);
    const res = await run(dir, [
      "matrix",
      '["plugins/alpha","plugins/secret"]',
      JSON.stringify({ "plugins/alpha--sha": ref, "plugins/secret--sha": ref }),
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, `[{"path":"plugins/alpha","ref":"${ref}"}]\n`);
  });

  it("fails when a publishable path has no release-please sha", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha")],
    });
    const res = await run(dir, ["matrix", '["plugins/alpha"]', "{}"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /no valid sha for plugins\/alpha/);
  });

  it("fails on malformed outputs JSON", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha")],
    });
    const res = await run(dir, ["matrix", '["plugins/alpha"]', "not json"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /outputs JSON object/);
  });
});

describe("catalog.mjs entry/matrix read the released revision", () => {
  it("entry pins the version and manifest read at the given ref, not the worktree", async () => {
    const integrity = sri("alpha-1.0.0");
    const registry = await startRegistry({ "/@wednesdayai%2falpha/1.0.0": integrity });
    try {
      const dir = makeRepo({
        catalog: { version: 1, plugins: [validEntry("alpha")] },
        plugins: [
          plugin(
            "alpha",
            { version: "1.0.0" },
            { manifest: { description: "old", providers: { webSearch: true } } },
          ),
        ],
      });
      const ref = commitAll(dir);
      writePlugins(dir, [
        plugin("alpha", { version: "2.0.0" }, { manifest: { description: "new" } }),
      ]);
      const res = await run(dir, ["entry", "plugins/alpha", ref], {
        ...process.env,
        NPM_REGISTRY_URL: registry.url,
      });
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout, "alpha 1.0.0\n");
      const entry = readCatalog(dir).plugins[0];
      assert.equal(entry.version, "1.0.0");
      assert.equal(entry.description, "old");
      assert.equal(entry.kind, "web-search");
      assert.equal(entry.integrity, integrity);
    } finally {
      registry.close();
    }
  });

  it("entry refuses a ref whose package has dependencies but no shrinkwrap", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha", { dependencies: { "left-pad": "1.3.0" } })],
    });
    const ref = commitAll(dir);
    writePlugins(dir, [
      plugin(
        "alpha",
        { dependencies: { "left-pad": "1.3.0" } },
        { files: { "npm-shrinkwrap.json": "{}\n" } },
      ),
    ]);
    const before = readFileSync(join(dir, "catalog.json"), "utf8");
    const registry = await startRegistry({});
    let res;
    try {
      res = await run(dir, ["entry", "plugins/alpha", ref], {
        ...process.env,
        NPM_REGISTRY_URL: registry.url,
      });
    } finally {
      registry.close();
    }
    assert.equal(res.code, 1);
    assert.match(res.stderr, /declares dependencies but ships no npm-shrinkwrap\.json/);
    assert.equal(readFileSync(join(dir, "catalog.json"), "utf8"), before);
  });

  it("matrix decides private/shrinkwrap from the tree at the release sha", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha"), plugin("secret", { private: true })],
    });
    const ref = commitAll(dir);
    writePlugins(dir, [plugin("secret", { private: false })]);
    const res = await run(dir, [
      "matrix",
      '["plugins/alpha","plugins/secret"]',
      JSON.stringify({ "plugins/alpha--sha": ref, "plugins/secret--sha": ref }),
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, `[{"path":"plugins/alpha","ref":"${ref}"}]\n`);
  });

  it("matrix refuses a dependency without shrinkwrap at the release sha", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("alpha")] },
      plugins: [plugin("alpha", { dependencies: { "left-pad": "1.3.0" } })],
    });
    const ref = commitAll(dir);
    writePlugins(dir, [
      plugin(
        "alpha",
        { dependencies: { "left-pad": "1.3.0" } },
        { files: { "npm-shrinkwrap.json": "{}\n" } },
      ),
    ]);
    const res = await run(dir, [
      "matrix",
      '["plugins/alpha"]',
      JSON.stringify({ "plugins/alpha--sha": ref }),
    ]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /declares dependencies but ships no npm-shrinkwrap\.json/);
  });
});

describe("catalog.mjs check gates every public package", () => {
  it("rejects a public package with dependencies and no shrinkwrap even when it is not catalogued", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("beta")] },
      plugins: [plugin("beta"), plugin("alpha", { dependencies: { "left-pad": "1.3.0" } })],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /declares dependencies but ships no npm-shrinkwrap\.json/);
  });

  it("accepts uncatalogued private packages with dependencies and public ones with a shrinkwrap", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("beta")] },
      plugins: [
        plugin("beta"),
        plugin("secret", { private: true, dependencies: { "left-pad": "1.3.0" } }),
        plugin(
          "alpha",
          { dependencies: { "left-pad": "1.3.0" } },
          { files: { "npm-shrinkwrap.json": "{}\n" } },
        ),
      ],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 0, res.stderr);
  });
});

describe("catalog.mjs optional dependencies and stale pins", () => {
  it("rejects a public package whose optionalDependencies have no shrinkwrap", async () => {
    const dir = makeRepo({
      catalog: { version: 1, plugins: [validEntry("beta")] },
      plugins: [plugin("beta"), plugin("alpha", { optionalDependencies: { "left-pad": "1.3.0" } })],
    });
    const res = await run(dir, ["check"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /declares dependencies but ships no npm-shrinkwrap\.json/);
  });

  async function entryAt(pinned, released) {
    const registry = await startRegistry({ [`/@wednesdayai%2falpha/${released}`]: sri("r") });
    try {
      const dir = makeRepo({
        catalog: { version: 1, plugins: [validEntry("alpha", { version: pinned })] },
        plugins: [plugin("alpha", { version: released })],
      });
      const ref = commitAll(dir);
      const before = readFileSync(join(dir, "catalog.json"), "utf8");
      const res = await run(dir, ["entry", "plugins/alpha", ref], {
        ...process.env,
        NPM_REGISTRY_URL: registry.url,
      });
      return { res, dir, before };
    } finally {
      registry.close();
    }
  }

  it("entry skips an older release and leaves a newer pin untouched", async () => {
    const { res, dir, before } = await entryAt("1.0.3", "1.0.2");
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stderr, /already pinned at newer version 1\.0\.3; leaving it/);
    assert.equal(res.stdout, "alpha 1.0.3\n");
    assert.equal(readFileSync(join(dir, "catalog.json"), "utf8"), before);
  });

  it("entry compares numeric prerelease identifiers beyond 2^53 exactly", async () => {
    const { res, dir, before } = await entryAt("1.0.0-9007199254740993", "1.0.0-9007199254740992");
    assert.equal(res.code, 0, res.stderr);
    assert.match(
      res.stderr,
      /already pinned at newer version 1\.0\.0-9007199254740993; leaving it/,
    );
    assert.equal(readFileSync(join(dir, "catalog.json"), "utf8"), before);
  });

  it("entry refuses to replace a pin whose version cannot be compared", async () => {
    const { res, dir, before } = await entryAt("not-a-version", "1.0.2");
    assert.equal(res.code, 1);
    assert.match(res.stderr, /incomparable version not-a-version/);
    assert.equal(readFileSync(join(dir, "catalog.json"), "utf8"), before);
  });

  it("entry accepts a same-version retry and an upgrade", async () => {
    for (const [pinned, released] of [
      ["1.0.2", "1.0.2"],
      ["1.0.2", "1.0.10"],
      ["1.0.0-rc.1", "1.0.0"],
    ]) {
      const { res, dir } = await entryAt(pinned, released);
      assert.equal(res.code, 0, `${pinned} -> ${released}: ${res.stderr}`);
      assert.equal(readCatalog(dir).plugins[0].version, released);
    }
  });
});
