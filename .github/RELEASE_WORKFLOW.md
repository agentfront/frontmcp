# Release Workflow

FrontMCP releases from long-lived `release/X.Y.x` branches, one per release line. `main` holds the next line. Every
published library and plugin carries the `versioning:synchronized` tag in its `project.json`, so all packages share one
version. FrontMCP's documentation lives on [frontmcp.dev](https://frontmcp.dev); see [Documentation](#documentation).

| Workflow                    | Started by                                 | Does                                                     |
| --------------------------- | ------------------------------------------ | -------------------------------------------------------- |
| `create-release-branch.yml` | Actions, by hand                           | Creates `release/X.Y.x` at `X.Y.0`                       |
| `publish-release.yml`       | Actions, by hand, on a `release/X.Y.x`     | Publishes a stable, rc or beta release                   |
| `cherry-pick-prompt.yml`    | A PR or stack merged into a release branch | Cherry-picks it to `main` as a PR                        |
| `perf-release.yml`          | A published GitHub release                 | Runs the performance tests and stores the baseline in it |

## 1. Create Release Branch

Inputs: major, minor, and the base branch (default `main`). It creates `release/X.Y.x` from the base, sets every
synchronized package to `X.Y.0` with exact internal `@frontmcp/*` pins (`scripts/normalize-internal-versions.mjs`),
refreshes `yarn.lock`, dates the `## [Unreleased]` CHANGELOG headings, and writes the commit through the GitHub API, which
signs it. Nothing is tagged or published.

## 2. Publish Release

Run it on the release branch. Inputs: `release_type` (`stable`, `rc`, `beta`), `pre_release_number` (empty for the
next one), `run_e2e` (default on), `dry_run`, and `footprint_gate` (default on).

1. **prepare**: the version comes from the line's tags (`scripts/compute-next-patch.mjs`): stable `X.Y.<next patch>`,
   rc `X.Y.<next patch>-rc.N`, beta `-beta.N`. It
   bumps the packages, generates a CycloneDX SBOM per package, writes the signed
   `chore(release): bump version to <version>` commit on the release branch, and builds.
2. **Pre-release gates** (rc and beta, with `run_e2e`): every `demo-e2e-*` project's tests and the Cloudflare deploy
   gate, which is skipped when the Cloudflare secrets are not set. Stable releases skip the gates.
3. **footprint**: measures the packages and compares them with the previous release's `footprint.json`. A size more
   than 10% larger fails the release, unless `footprint_gate` is off.
4. **publish**: one job per package: `npm pack`, build provenance and SBOM attestations, then
   `npm publish --tag <dist-tag>`. A version already on npm with the same tarball is skipped.
5. **finalize**: release notes (`scripts/release-notes.mjs`, stable only), the signed `vX.Y.Z` tag, the GitHub release
   (a pre-release for rc and beta), the `frontmcp-release` dispatch to frontmcp.dev (stable and rc), and the SBOMs and
   footprint attached to the release.
6. **cherry-pick-version-to-main**: after a stable release that is the highest stable tag, opens a
   `chore: sync version to vX.Y.Z` PR that brings `main`'s package versions to it.

`dry_run` skips publish and finalize; prepare still writes the bump commit. A re-run of a failed job keeps the run's
revision: after a fix on the branch, dispatch a new run.

### npm dist-tags and the GitHub Latest release

`scripts/release-dist-tag.mjs` decides both when they are written: each publish job for its package right before
`npm publish`, and finalize for `@frontmcp/sdk` right before the GitHub release. It reads origin's `vX.Y.Z` tags and
the package's versions on the npm registry at that moment; pre-releases do not count. So a re-run decides again, and a
higher release that reached the registry counts even if its run never tagged it. prepare's value is only shown in the
summaries.

| Release                                                           | npm dist-tag | GitHub Latest |
| ----------------------------------------------------------------- | ------------ | ------------- |
| rc or beta                                                        | `rc`, `beta` | no            |
| The highest stable version                                        | `latest`     | yes           |
| The highest stable version of an older major (1.15.6 after 2.0.0) | `latest-1`   | no            |
| An older line of its major (2.0.6 after 2.1.0)                    | `latest-2.0` | no            |

So a patch on an older line never moves `latest`, which `npm install` and `frontmcp upgrade` use by default. npm
refuses dist-tags that are semver ranges, so `1` and `1.x` cannot be tags, but they work as ranges:
`npm install @frontmcp/sdk@1` and `frontmcp upgrade --to 1` stay on 1.x.

Stable runs share one concurrency group (`publish-release-stable`) across all release branches, so a stable run starts
only after the one before it has finished, and its tag check sees that release. rc and beta runs keep one group per
branch. GitHub keeps one waiting run per group: a third stable dispatch, while one runs and one waits, cancels the
waiting one.

## 3. Cherry-pick to main

A PR merged into a `release/*` branch is cherry-picked onto `main` as a PR, with the internal versions re-pinned to
`main`'s line. A native stack is cherry-picked as one PR when its top PR merges; run the workflow by hand with the stack
number when it does not. A conflict opens an issue. The workflow's token cannot push changes to `.github/workflows/`, so
such a cherry-pick is handed to a maintainer with the command that finishes it (`scripts/cherry-pick-stack.mjs local-pr`).

## Secrets

- `DOCS_SYNC_TOKEN` (organization secret): writes the bump commit, the tag and the GitHub release, and sends the
  frontmcp.dev dispatch, so it needs Contents: read and write on `agentfront/frontmcp` and `agentfront/frontmcp.dev`.
  It is set only in the steps that use it; checkouts keep no credentials in `.git/config`.
- `OPENAI_API_KEY`: the release notes.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare deploy gate (see `cloudflare-deploy-gate.yml`).
- No npm token: the publish job uses npm trusted publishing (OIDC, npm 11.5.1 or later). Each `@frontmcp/*` package on
  npmjs.com has a trusted publisher: GitHub Actions, `agentfront/frontmcp`, workflow `publish-release.yml`, environment
  `release`. A new package is published by hand once before its trusted publisher can be added.

## Documentation

FrontMCP's documentation is [frontmcp.dev](https://frontmcp.dev), built from the `agentfront/frontmcp.dev` repository.
This repository has no docs site. It connects to the docs in four places:

- **The release pass:** after publishing a stable or rc release, the publish workflow sends `repository_dispatch`
  `frontmcp-release` (`{ version, tag, previousTag }`) to `agentfront/frontmcp.dev`. There, Codex drafts the docs
  changes from this release's diff and pull request descriptions, and a "Move to FrontMCP X.Y.Z" pull request opens for
  review (frontmcp.dev's `docs/release-pass.md`). An rc (`1.15.0-rc.1`) opens it as a draft, checked against the rc, and
  the stable release bumps it and marks it ready, so the docs work is done before release day. A beta sends nothing, and
  frontmcp.dev skips a version that is not newer than the one it documents, such as a patch on an older line.
- **Release highlights:** the publish workflow writes them into the GitHub Release body as a hidden
  `CARD_MDX_START … CARD_MDX_END` block, and frontmcp.dev's releases page reads them from there.
- **What changed for users:** each PR's "User-facing change" section. The release pass gives these to Codex as its main
  input, so a change users see needs one.
- **The skills catalog** (`libs/skills/catalog`) is the documentation that ships with FrontMCP. It stays in this
  repository and changes in the same PR as the behavior it describes.
