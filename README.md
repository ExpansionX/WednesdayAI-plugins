# WednesdayAI Plugins

Community plugin/extension monorepo for [WednesdayAI](https://github.com/ExpansionX/WednesdayAI-core).

## Repository Structure

```
extensions/       Bundled extension packages (discovered by the gateway)
  skillweaver/    SkillWeaver — compositional skill routing
plugins/          Unbundled plugin packages (npm-installable)
  brave-search/
  example/
  lifecycle-fixture/
docs/             Documentation
  plugin-contract.md   Per-plugin layout and manifest schema
dev-docs/         Engineering record (ADRs, workstreams, logs)
```

## Creating a Plugin/Extension

Each plugin lives in `extensions/<id>/` or `plugins/<id>/` with:

```
<id>/
  openclaw.plugin.json   Plugin manifest
  package.json            npm package: @wednesdayai/<id>
  index.ts                Entry point: export default { register(api) { ... } }
  src/                    Implementation
```

Plugins import from `wednesdayai/plugin-sdk` (workspace-linked during development).

## Installing a Plugin

Bundled extensions (`extensions/`) are shipped with WednesdayAI. Published plugins (`plugins/`) are listed in [`catalog.json`](./catalog.json) — which pins each release's version and sha512 integrity — and installed via:

```bash
wednesdayai plugins install brave-search
```

The catalog lists only published, verified artifacts. Private reference fixtures (`example`, `lifecycle-fixture`) are never published and never listed.

To verify a published artifact by hand:

```bash
npm pack @wednesdayai/brave-search@<version>
gh attestation verify *.tgz --repo ExpansionX/WednesdayAI-plugins \
  --cert-identity https://github.com/ExpansionX/WednesdayAI-plugins/.github/workflows/release.yml@refs/heads/main
```

For local development, copy to `~/.openclaw/extensions/<id>/` and restart the gateway.

## Versioning

Each plugin versions independently via per-plugin SemVer (ADR 0028 §4). A single
`release.yml` runs release-please on push to `main`, then publishes released
packages with npm trusted publishing (provenance is generated automatically),
verifies the attestation, and writes the catalog entry back to `main` as
`github-actions[bot]`. Tags created with a `GITHUB_TOKEN` do not trigger
workflows, which is why publishing shares the `release.yml` run.

See [`docs/plugin-contract.md`](./docs/plugin-contract.md) for the full manifest schema and layout rules.

## New package bootstrap

The first publish of a new package needs a one-time npm token; afterwards switch the package to trusted publishing:

```bash
npm trust github <pkg> --file release.yml --repo ExpansionX/WednesdayAI-plugins --allow-publish --yes
```
