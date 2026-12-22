import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./npm-setup.mjs", import.meta.url));

// A stand-in npx: logs its arguments, and the package.json a publish would send.
const FAKE_NPX = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const entry = { args };
if (args.includes("publish")) {
  entry.manifest = JSON.parse(readFileSync("package.json", "utf8"));
  writeFileSync(process.env.FAKE_PUBLISHED, "");
}
appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\\n");
process.exit(args.includes(process.env.FAKE_FAIL) ? 1 : 0);
`;

let dir;
let server;
let published;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "npm-setup-test-"));
  published = join(dir, "published");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "npx"), FAKE_NPX);
  chmodSync(join(dir, "bin", "npx"), 0o755);
  const plugin = (id, pkg) => {
    mkdirSync(join(dir, "plugins", id), { recursive: true });
    writeFileSync(join(dir, "plugins", id, "package.json"), JSON.stringify(pkg));
  };
  plugin("alpha", { name: "@wednesdayai/alpha", private: false });
  plugin("hidden", { name: "@wednesdayai/hidden", private: true });
  plugin("odd", { name: "@someone/odd" });
  server = createServer((_req, res) => {
    let exists = true;
    try {
      readFileSync(published);
    } catch {
      exists = false;
    }
    res.writeHead(exists ? 200 : 404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
});
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function run(id, { exists = false, fail = "" } = {}) {
  const log = join(dir, "log");
  writeFileSync(log, "");
  rmSync(published, { force: true });
  if (exists) writeFileSync(published, "");
  const child = spawn(process.execPath, [SCRIPT, ...(id ? [id] : [])], {
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
      NPM_REGISTRY_URL: `http://127.0.0.1:${server.address().port}`,
      NPM_SETUP_ROOT: dir,
      FAKE_LOG: log,
      FAKE_PUBLISHED: published,
      FAKE_FAIL: fail,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  return { code, output, calls };
}

const TRUST =
  "trust github @wednesdayai/alpha --file release.yml --repo ExpansionX/WednesdayAI-plugins " +
  "--env npm-publish --allow-publish --yes";

describe("npm-setup", () => {
  it("publishes a placeholder for a new package, then trusts release.yml", async () => {
    const { code, calls, output } = await run("alpha");
    assert.equal(code, 0, output);
    const [who, publish, trust] = calls;
    assert.match(who.args.join(" "), /whoami$/);
    assert.match(publish.args.join(" "), /publish --access public --tag bootstrap$/);
    assert.equal(publish.manifest.name, "@wednesdayai/alpha");
    assert.equal(publish.manifest.version, "0.0.1-bootstrap");
    assert.ok(trust.args.join(" ").endsWith(TRUST));
    assert.equal(calls.length, 3);
  });

  it("does not publish over a package that exists", async () => {
    const { code, calls } = await run("alpha", { exists: true });
    assert.equal(code, 0);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.join(" ").endsWith(TRUST));
  });

  it("shows the current trusted publishers when npm refuses the new one", async () => {
    const { code, calls, output } = await run("alpha", { exists: true, fail: "github" });
    assert.equal(code, 1);
    assert.match(calls.at(-1).args.join(" "), /trust list @wednesdayai\/alpha$/);
    assert.match(output, /already set up/);
  });

  it("stops before npm when nobody is signed in", async () => {
    const { code, calls, output } = await run("alpha", { fail: "whoami" });
    assert.equal(code, 1);
    assert.equal(calls.length, 1);
    assert.match(output, /npm login/);
  });

  for (const id of [undefined, "missing", "hidden", "odd", "../alpha"]) {
    it(`refuses ${id ?? "no plugin id"} without calling npm`, async () => {
      const { code, calls } = await run(id);
      assert.equal(code, 1);
      assert.equal(calls.length, 0);
    });
  }
});
