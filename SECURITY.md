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

Every `@frontmcp/*` package is published by [`.github/workflows/publish-release.yml`](.github/workflows/publish-release.yml). You can check that a package you installed came from that workflow, unchanged.

- **npm provenance and registry signatures.** In a project that depends on `@frontmcp/*` packages, run:

  ```bash
  npm audit signatures
  ```

  It checks the registry signature of every installed package and the provenance attestation of those that have one. Each `@frontmcp/*` package should be counted under "verified attestations".

- **GitHub artifact attestations.** Each published tarball has a build provenance attestation and an SBOM attestation, signed through Sigstore by the release workflow. Download the tarball from npm and verify it with the [GitHub CLI](https://cli.github.com/):

  ```bash
  npm pack @frontmcp/sdk@<version>
  gh attestation verify frontmcp-sdk-<version>.tgz --repo agentfront/frontmcp \
    --signer-workflow agentfront/frontmcp/.github/workflows/publish-release.yml
  gh attestation verify frontmcp-sdk-<version>.tgz --repo agentfront/frontmcp \
    --predicate-type https://cyclonedx.org/bom
  ```

  The first command checks the build provenance, the second the SBOM attestation. Releases published before the workflow added attestations have npm provenance only.

- **SBOMs.** Each GitHub release carries a CycloneDX SBOM per package, `sbom-<package>.cdx.json`. The release workflow stops before publishing if one cannot be generated.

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
