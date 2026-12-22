# Publishing

Plugins are published to npm automatically via GitHub Actions when a release-please Release PR is merged.

## Release flow

1. Changes land on `main` (via PR merge).
2. [release-please](https://github.com/googleapis/release-please) detects changes in `plugins/<id>/` and opens a Release PR for that plugin.
3. Merging the Release PR creates a tag `<id>-v<semver>` and updates the plugin's `CHANGELOG.md`.
4. The `release.yml` workflow — the only release workflow, because tags made by release-please never trigger other workflows — builds `plugins/<id>/` at the released revision and runs `npm publish --provenance --access public`, authenticating via npm trusted publishing (OIDC) in the protected `npm-publish` environment.
5. `release.yml` then verifies the published artifact's SLSA provenance (signed by `release.yml@refs/heads/main`, source revision equal to the released revision) and commits the pinned entry (`version` + sha512 `integrity`, read from the released revision) back to `catalog.json` as `github-actions[bot]`.

## Publishing credentials

There is no `NPM_TOKEN`. Publishing authenticates with npm trusted publishing (OIDC): the npm package must list this repo's `.github/workflows/release.yml` as a trusted publisher, and the publish job runs in the protected `npm-publish` GitHub environment. `--provenance` attaches the SLSA attestation that `scripts/verify-provenance.mjs` checks after every publish.

## First release of a new plugin

npm has no scope-wide trusted publisher. A trusted publisher is set per package, and only on a package that already exists, so OIDC cannot make the first publish of a new `@wednesdayai/<id>`. Before a new plugin's first release PR merges, a maintainer logged in to npm runs once:

```bash
npm login                                          # if `npm whoami` fails
node scripts/bootstrap-npm.mjs <id> --dry-run      # optional: show what it would do
node scripts/bootstrap-npm.mjs <id>
```

It publishes a placeholder `@wednesdayai/<id>@0.0.1-bootstrap` under the `bootstrap` dist-tag, then runs `npm trust github` to trust `ExpansionX/WednesdayAI-plugins` `release.yml` in the `npm-publish` environment (publish permission only). npm asks for your 2FA code at each step. Re-running is safe: a package that exists skips the placeholder, and one that already trusts `release.yml` skips the trust.

If a release PR merged first, the `publish` job fails with `<name> is not on npm yet`. Run the script, then **Re-run failed jobs** on that run.

## Must-bump-on-touch

Release-please bumps the version of any plugin whose files changed since the last release. A docs-only commit inside `plugins/<id>/` still triggers a patch bump. This is intentional — it keeps the npm package in sync with the repo state.

## Recovering a failed release run

`release-please`, `matrix`, `publish` and `catalog` are separate jobs. release-please tags the release in its own job, so if a later job fails, use **Re-run failed jobs** on the same run: the release-please outputs are kept and publishing resumes. Publishing is idempotent (an already-published version is skipped), and the provenance check retries while the registry catches up. If the `release-please` job itself fails, re-running it reports no new release (the tag already exists), so nothing is published from that run.

Known limit: npm provenance records the run's `GITHUB_SHA`, and `verify-provenance.mjs` requires it to equal the released revision. If `main` moved on after release-please tagged (a queued run), the first step of `publish` fails with `run revision … is not the released revision` and nothing is published. A re-run keeps the same `GITHUB_SHA`, so it does not fix this. That release stays unpublished until the next release PR (or a manual operator publish, which carries no `release.yml@refs/heads/main` provenance). A dispatch at the tag cannot work: its signer ref would be `refs/tags/…`, and `verify-provenance.mjs` and core pin `refs/heads/main`.
