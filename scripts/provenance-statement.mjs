// Source-revision checks on a verified SLSA v1 in-toto statement. Dependency-free so it
// is testable without the Sigstore packages. npm's provenance records the triggering run's
// GITHUB_SHA as buildDefinition.resolvedDependencies[].digest.gitCommit.

const SHA_RE = /^[0-9a-f]{40}$/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function statementSourceCommits(statement) {
  const deps = statement?.predicate?.buildDefinition?.resolvedDependencies;
  if (!Array.isArray(deps)) return [];
  const commits = [];
  for (const dep of deps) {
    if (isRecord(dep) && isRecord(dep.digest) && typeof dep.digest.gitCommit === "string") {
      commits.push(dep.digest.gitCommit);
    }
  }
  return commits;
}

// Fails closed: a missing gitCommit, or an expected revision that is not a 40-hex sha,
// never matches.
export function matchesSourceRevision(statement, ref) {
  if (typeof ref !== "string" || !SHA_RE.test(ref)) return false;
  return statementSourceCommits(statement).includes(ref);
}
