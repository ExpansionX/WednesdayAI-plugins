import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { matchesSourceRevision, statementSourceCommits } from "./provenance-statement.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function statement(...commits) {
  return {
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        resolvedDependencies: commits.map((gitCommit) => ({
          uri: "git+https://github.com/ExpansionX/WednesdayAI-plugins@refs/heads/main",
          digest: gitCommit === undefined ? {} : { gitCommit },
        })),
      },
    },
  };
}

describe("provenance source revision", () => {
  it("matches when a resolved dependency carries the expected gitCommit", () => {
    assert.deepEqual(statementSourceCommits(statement(SHA_A)), [SHA_A]);
    assert.equal(matchesSourceRevision(statement(SHA_A), SHA_A), true);
  });

  it("rejects a different commit", () => {
    assert.equal(matchesSourceRevision(statement(SHA_A), SHA_B), false);
  });

  it("rejects a statement without any gitCommit", () => {
    assert.equal(matchesSourceRevision(statement(undefined), SHA_A), false);
    assert.equal(matchesSourceRevision({ predicate: {} }, SHA_A), false);
    assert.equal(matchesSourceRevision(null, SHA_A), false);
  });

  it("rejects a ref that is not a 40-hex sha", () => {
    assert.equal(matchesSourceRevision(statement("abc"), "abc"), false);
    assert.equal(matchesSourceRevision(statement(SHA_A.toUpperCase()), SHA_A.toUpperCase()), false);
  });
});
