# Secure development practices mapped to NIST SSDF

This page maps what the FrontMCP repository already does to the four practice groups of the NIST Secure Software Development Framework, [SP 800-218 v1.1](https://csrc.nist.gov/pubs/sp/800/218/final). It describes current practice and its gaps. It is not a claim of conformance or an attestation.

## PO: Prepare the organization

| Practice                   | In this repository                                                                                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PO.1 Security requirements | [SECURITY.md](../../SECURITY.md): reporting channels, response times, supported versions. [SECURITY-TESTS.md](../../SECURITY-TESTS.md): the security properties of a server, by layer, each with a test category.                                                                                |
| PO.3 Supporting toolchains | CI in `.github/workflows/push.yml` (lint, typecheck, build, unit, e2e and security tests), CodeQL in `.github/workflows/codeql.yml`, Dependabot in `.github/dependabot.yml`. ESLint fails on regular expressions with super-linear backtracking (`eslint-plugin-regexp` in `eslint.config.mjs`). |
| PO.5 Secure environments   | `push.yml` runs with `permissions: contents: read`; workflows that write declare it. Publishing runs in the `release` environment. `.yarnrc.yml` refuses Git-URL dependencies (`approvedGitRepositories: []`).                                                                                   |

## PS: Protect the software

| Practice                              | In this repository                                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PS.1 Protect all forms of code        | Rules on `main`: changes go through a pull request with one approving review, the CodeRabbit check and CodeQL code scanning; linear history; no force pushes or deletion.                               |
| PS.2 Verify release integrity         | `.github/workflows/publish-release.yml` publishes to npm with OIDC trusted publishing, so each version carries an npm provenance attestation (SLSA provenance). Release tags are annotated, not signed. |
| PS.3 Archive and protect each release | Every release has a git tag and a GitHub release. The release carries a CycloneDX SBOM for each published package (`sbom-<package>.cdx.json`, made by `@cyclonedx/yarn-plugin-cyclonedx`).              |

## PW: Produce well-secured software

| Practice                                  | In this repository                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PW.1 Design to meet security requirements | The layer model in [SECURITY-TESTS.md](../../SECURITY-TESTS.md): sign-in, identity, authorization, sessions and transports, HTTP surface, governed execution.                                                                                                                            |
| PW.4 Reuse well-secured software          | `yarn install --immutable` in CI. Root `resolutions` in `package.json` pin patched transitive versions. The "Dependency Audit" job in `push.yml` fails on new high or critical advisories in runtime dependencies; accepted exceptions are listed there with a reason and a review date. |
| PW.7 Review code                          | Every pull request to `main` needs an approving review and the CodeRabbit review check.                                                                                                                                                                                                  |
| PW.8 Test executable code                 | Unit and e2e suites (`apps/e2e`) on every pull request. The security test suite (private submodule `security-tests`) runs in the "Security Tests" job of `push.yml`. CodeQL analyses JavaScript, TypeScript and the workflows.                                                           |

## RV: Respond to vulnerabilities

| Practice                                  | In this repository                                                                                                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RV.1 Identify and confirm vulnerabilities | GitHub private vulnerability reporting and the email in SECURITY.md; Dependabot alerts; the dependency audit job; CodeQL.                                                          |
| RV.2 Assess, prioritize and remediate     | [vulnerability-handling.md](vulnerability-handling.md): triage, fixes on `release/X.Y.x`, patch releases, advisories and CVEs, and the EU CRA Article 14 reporting clocks.         |
| RV.3 Analyze root causes                  | Each security fix adds a regression test to the security suite under its category code (`ATK-<CODE>-NN`), so the same class of weakness is tested on every layer that has to hold. |

## Known gaps

- Release tags and commits are not signed; release integrity rests on npm provenance.
- No written threat model beyond the layer table in SECURITY-TESTS.md.
- SBOM generation does not block a release: if it fails, the release goes out without SBOMs and the workflow shows a warning.
