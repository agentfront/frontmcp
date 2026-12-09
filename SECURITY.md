# Security Policy

FrontMCP takes security seriously. We appreciate your efforts to responsibly disclose vulnerabilities and will make every effort to acknowledge your contributions.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, report them privately on GitHub, with [Report a vulnerability](https://github.com/agentfront/frontmcp/security/advisories/new) on this repository's Security tab, or by email to **[david@frontegg.com](mailto:david@frontegg.com)**.

When reporting a vulnerability, please include:

- A clear description of the vulnerability
- Steps to reproduce the issue
- Affected versions
- Potential impact assessment
- Any suggested fixes (if available)

### What to Expect

- **Initial Response**: We aim to acknowledge receipt within 48 hours
- **Status Updates**: We will provide updates on the investigation within 7 days
- **Resolution**: We will work to address confirmed vulnerabilities promptly and coordinate disclosure timing with you

The process behind this policy is in [docs/security/vulnerability-handling.md](docs/security/vulnerability-handling.md), how our development practices map to NIST SSDF is in [docs/security/ssdf.md](docs/security/ssdf.md), and the framework's threat model is in [docs/security/threat-model.md](docs/security/threat-model.md).

## Supported Versions

Every `@frontmcp/*` package and the `frontmcp` CLI are released together, at the same version.

| Version                  | Supported |
| ------------------------ | --------- |
| The latest minor release | Yes       |
| Earlier minor releases   | No        |

**Policy**: Only the latest minor version receives security updates. We recommend always using the latest version.

**Runtime**: Node.js 24+ (LTS) is required.

## Verifying a Release

Every `@frontmcp/*` package is published by [`.github/workflows/publish-release.yml`](.github/workflows/publish-release.yml). The checks below show that a package came from that workflow. Each one says what it covers.

- **Registry signatures and npm provenance, per package.** In a project that depends on `@frontmcp/*` packages, list the ones with verified provenance:

  ```bash
  npm audit signatures --json --include-attestations \
    | jq -r '.verified[] | select(.name | startswith("@frontmcp/"))
        | "\(.name)@\(.version) \(.attestations.provenance.predicateType)"'
  ```

  Every `@frontmcp/*` package in your lockfile should be listed with `https://slsa.dev/provenance/v1`. If one is missing, it has no verified provenance. The summary from a plain `npm audit signatures` counts all your dependencies together, so it can't show that a given package was verified. To check a single version, run `npm view @frontmcp/sdk@<version> dist.attestations`.

  These commands check the registry's signatures and attestations for the versions your lockfile names. They don't read the files installed in `node_modules`.

- **GitHub artifact attestations, per tarball.** Each published tarball has a build provenance attestation and an SBOM attestation, signed through Sigstore by the release workflow. Download the tarball from npm and verify it with the [GitHub CLI](https://cli.github.com/):

  ```bash
  npm pack @frontmcp/sdk@<version> --json | jq -r '.[0].integrity'
  gh attestation verify frontmcp-sdk-<version>.tgz --repo agentfront/frontmcp \
    --signer-workflow agentfront/frontmcp/.github/workflows/publish-release.yml
  gh attestation verify frontmcp-sdk-<version>.tgz --repo agentfront/frontmcp \
    --predicate-type https://cyclonedx.org/bom
  ```

  The two `gh` commands check the build provenance and the SBOM attestation of the tarball you just downloaded. Repeat them for each `@frontmcp/*` package you use.

- **Matching your install to the verified tarball.** The first command above prints the tarball's `integrity`. Compare it with the `integrity` your lockfile records for that package, for example `packages["node_modules/@frontmcp/sdk"].integrity` in `package-lock.json`. If they match, your package manager installed the attested tarball. (Yarn Berry's `checksum` is computed over its own cache archive, so it can't be compared this way.) To check the files now on disk, unpack the verified tarball and compare it with the installed copy:

  ```bash
  mkdir verified && tar -xzf frontmcp-sdk-<version>.tgz -C verified
  diff -r verified/package node_modules/@frontmcp/sdk
  ```

- **Older releases.** Versions 1.15.2 and earlier were published before the workflow added GitHub artifact attestations. They have npm provenance only, and `gh attestation verify` returns HTTP 404 for them.

- **SBOMs.** Each GitHub release carries a CycloneDX SBOM per package, `sbom-<package>.cdx.json`. The release workflow stops before writing anything in two cases: an SBOM can't be generated, or the release branch gains a dependency change after the SBOMs were generated.

- **Release commits and tags.** The workflow creates the version bump commit through the GitHub API, so GitHub signs it and shows it as Verified. The release tag `v<version>` points at that commit.

## Security Features

FrontMCP implements security best practices throughout the framework:

### Cryptography

- **Encryption**: AES-256-GCM for symmetric encryption
- **Key Derivation**: HKDF-SHA256 (RFC 5869)
- **Hashing**: SHA-256 via @noble/hashes
- **JWT**: jose library for JSON Web Token handling
- **PKCE**: OAuth PKCE support (RFC 7636)

### Data Protection

- Encrypted session storage
- Encrypted credential vault
- Timing-safe comparisons for sensitive operations
- Cross-platform crypto (Node.js native + browser @noble implementations)

### Code Quality

- Coverage thresholds in each project's Jest config, enforced in CI
- Strict TypeScript (no `any` types without justification)
- CodeQL code scanning on every pull request
- Dependabot alerts and version updates, and a CI gate that fails on moderate, high or critical advisories in runtime dependencies
- A security test suite run in CI
- ESLint rules, including `eslint-plugin-regexp`, so regexes on outside input stay linear

## External Packages

The following packages have been moved to their own repositories and maintain separate security policies:

- `ast-guard`
- `vectoriadb`
- `enclave-vm`
- `json-schema-to-zod-v3`
- `mcp-from-openapi`

Please refer to their respective repositories for security-related information.

## Acknowledgments

We thank the security researchers and community members who help keep FrontMCP secure through responsible disclosure.
