import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOOTSTRAP_VERSION, main, trustListHasReleaseWorkflow } from "./bootstrap-npm.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function repoWith(id, pkg) {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-npm-test-"));
  roots.push(root);
  mkdirSync(join(root, "plugins", id), { recursive: true });
  writeFileSync(join(root, "plugins", id, "package.json"), JSON.stringify(pkg));
  return root;
}

const PKG = {
  name: "@wednesdayai/next-plugin",
  version: "1.0.0",
  repository: { type: "git", url: "git+https://github.com/ExpansionX/WednesdayAI-plugins.git" },
};
const TRUSTED = JSON.stringify([
  { type: "github", repository: "ExpansionX/WednesdayAI-plugins", file: "release.yml" },
]);

// A fake npm: records each call, and answers from the given table (first matching prefix).
function fakeNpm(answers = {}) {
  const calls = [];
  const npm = (args, opts = {}) => {
    const call = { args, cwd: opts.cwd };
    if (args[0] === "publish") {
      call.placeholder = JSON.parse(readFileSync(join(opts.cwd, "package.json"), "utf8"));
    }
    calls.push(call);
    const key = Object.keys(answers).find((prefix) => args.join(" ").startsWith(prefix));
    return key ? answers[key] : { status: 0, stdout: "" };
  };
  return { npm, calls };
}

async function run(argv, { root, npm, exists = false }) {
  const errors = [];
  const original = console.error;
  console.error = (line) => errors.push(line);
  const log = console.log;
  console.log = () => {};
  try {
    const code = await main(argv, { root, npm, packageExists: async () => exists });
    return { code, errors };
  } finally {
    console.error = original;
    console.log = log;
  }
}

describe("bootstrap-npm", () => {
  it("publishes a placeholder under the bootstrap tag, then trusts release.yml", async () => {
    const root = repoWith("next-plugin", PKG);
    const { npm, calls } = fakeNpm({ "trust list": { status: 1, stdout: "" } });
    const { code } = await run(["next-plugin"], { root, npm });
    assert.equal(code, 0);
    assert.deepEqual(
      calls.map((c) => c.args.slice(0, 2).join(" ")),
      ["whoami", "publish --tag", "trust list", "trust github"],
    );
    const publish = calls[1];
    assert.deepEqual(publish.args, ["publish", "--tag", "bootstrap", "--access", "public"]);
    assert.equal(publish.placeholder.name, "@wednesdayai/next-plugin");
    assert.equal(publish.placeholder.version, BOOTSTRAP_VERSION);
    assert.deepEqual(calls[3].args, [
      "trust",
      "github",
      "@wednesdayai/next-plugin",
      "--repo",
      "ExpansionX/WednesdayAI-plugins",
      "--file",
      "release.yml",
      "--env",
      "npm-publish",
      "--allow-publish",
      "--yes",
    ]);
  });

  it("does nothing more for a package that exists and already trusts release.yml", async () => {
    const root = repoWith("next-plugin", PKG);
    const { npm, calls } = fakeNpm({ "trust list": { status: 0, stdout: TRUSTED } });
    const { code } = await run(["next-plugin"], { root, npm, exists: true });
    assert.equal(code, 0);
    assert.deepEqual(
      calls.map((c) => c.args[0] + (c.args[1] ? ` ${c.args[1]}` : "")),
      ["whoami", "trust list"],
    );
  });

  it("adds only the trust for a package that exists without one", async () => {
    const root = repoWith("next-plugin", PKG);
    const { npm, calls } = fakeNpm({ "trust list": { status: 0, stdout: "[]" } });
    const { code } = await run(["next-plugin"], { root, npm, exists: true });
    assert.equal(code, 0);
    assert.equal(
      calls.some((c) => c.args[0] === "publish"),
      false,
    );
    assert.equal(calls.at(-1).args.slice(0, 2).join(" "), "trust github");
  });

  it("passes --dry-run through and skips the trust list for a package that does not exist", async () => {
    const root = repoWith("next-plugin", PKG);
    const { npm, calls } = fakeNpm();
    const { code } = await run(["next-plugin", "--dry-run"], { root, npm });
    assert.equal(code, 0);
    assert.equal(calls[1].args.includes("--dry-run"), true);
    assert.equal(
      calls.some((c) => c.args.join(" ").startsWith("trust list")),
      false,
    );
    assert.equal(calls.at(-1).args.includes("--dry-run"), true);
  });

  it("stops before trusting when the placeholder publish fails", async () => {
    const root = repoWith("next-plugin", PKG);
    const { npm, calls } = fakeNpm({ publish: { status: 1, stdout: "" } });
    const { code, errors } = await run(["next-plugin"], { root, npm });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /placeholder publish failed/);
    assert.equal(
      calls.some((c) => c.args[0] === "trust"),
      false,
    );
  });

  it("refuses when not logged in to npm", async () => {
    const root = repoWith("next-plugin", PKG);
    const { npm } = fakeNpm({ whoami: { status: 1, stdout: "" } });
    const { code, errors } = await run(["next-plugin"], { root, npm });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /npm login/);
  });

  it("refuses a package name that does not match the plugin id", async () => {
    const root = repoWith("next-plugin", { ...PKG, name: "@wednesdayai/other" });
    const { npm, calls } = fakeNpm();
    const { code, errors } = await run(["next-plugin"], { root, npm });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /expected @wednesdayai\/next-plugin/);
    assert.equal(calls.length, 0);
  });

  it("refuses a private plugin and a missing or malformed id", async () => {
    const root = repoWith("next-plugin", { ...PKG, private: true });
    const { npm } = fakeNpm();
    assert.equal((await run(["next-plugin"], { root, npm })).code, 1);
    assert.equal((await run([], { root, npm })).code, 1);
    assert.equal((await run(["../etc"], { root, npm })).code, 1);
  });

  it("matches a trust list by repository and workflow file", () => {
    assert.equal(trustListHasReleaseWorkflow(TRUSTED), true);
    assert.equal(trustListHasReleaseWorkflow("[]"), false);
    assert.equal(trustListHasReleaseWorkflow("not json"), false);
    assert.equal(
      trustListHasReleaseWorkflow(
        JSON.stringify([{ repository: "someone/else", file: "release.yml" }]),
      ),
      false,
    );
  });
});
