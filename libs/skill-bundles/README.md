# @frontmcp/skill-bundles

The tools behind the skill bundles of FrontMCP. A bundle holds skills, the API operations they use, and how to call them, as one versioned file that can be signed. This package compiles a bundle from an OpenAPI document, signs and verifies it, loads it from a file, an npm package or your SaaS, and keeps a tamper-evident audit log of what the skills did.

[![npm](https://img.shields.io/npm/v/@frontmcp/skill-bundles.svg)](https://www.npmjs.com/package/@frontmcp/skill-bundles) [![License](https://img.shields.io/npm/l/@frontmcp/skill-bundles.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

To serve a bundle from a FrontMCP server, install [`@frontmcp/plugin-skilled-openapi`](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi), which depends on this package. Install this one directly to build and sign bundles in CI, or to set up the audit log.

## Install

```bash
npm install @frontmcp/skill-bundles @frontmcp/lazy-zod zod
```

`@frontmcp/lazy-zod` is a peer dependency. Requires Node.js 24 or later. Keep every `@frontmcp/*` package in your app on the same version.

## Usage

### Compile a bundle

`compileSkilledBundleFromOpenApi()` takes an OpenAPI document and the skills that refer to its operations by `operationId`. An operation no skill names is left out, and a skill that names an unknown one, or an id that several operations have, throws:

```ts
import { compileSkilledBundleFromOpenApi } from '@frontmcp/skill-bundles';

const bundle = await compileSkilledBundleFromOpenApi(
  openapiDocument,
  [
    {
      id: 'refunds',
      name: 'refunds',
      description: 'Refund an invoice.',
      instructions: 'Find the invoice, then refund it.',
      operationIds: ['getInvoice', 'refundInvoice'],
    },
  ],
  { bundleId: 'acme:billing', version: '1.0.0', baseUrl: 'https://api.example.com' },
);
```

A `$ref` to another document is not read by default, and an operation that needs one throws. Pass `refResolution: { allowedProtocols: ['https'], allowedHosts: ['schemas.example.com'] }` to read it.

### Keep an audit log

`skillsConfig.audit` of `@FrontMcp` takes a signer and a store from this package. `@frontmcp/plugin-skilled-openapi` registers the audit module; without the plugin, register it once at boot:

```ts
import { setSkillAuditFactory } from '@frontmcp/sdk';
import * as auditModule from '@frontmcp/skill-bundles';

setSkillAuditFactory(() => auditModule);
```

## What it exports

| Area            | Exports                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Bundles         | `resolvedBundleSchema`, `parseOverlay`, `BundleStore`, `diffBundles`, `compareBundleVersions`, `resolveSkillLoadOrder`    |
| Sources         | `createBundleSource`, `StaticSource`, `NpmSource`, `SaasPullSource`, `InlineSource`, `FilesystemSkillsSource`             |
| Signing         | `canonicalize`, `bundleDigest`, `verifyBundleSignature`                                                                   |
| Pushed bundles  | `BundlePushJwtVerifier`, `pushBodyDigest`, `WebhookReplayGuard`, `createStorageReplayNonceStore`                          |
| OpenAPI         | `compileSkilledBundleFromOpenApi`, `classifyOperations`, `extractOpReferences`                                            |
| Audit log       | `SkillAuditWriter`, `Hs256AuditSigner`, `Rs256AuditSigner`, `MemoryAuditStore`, `StorageAdapterAuditStore`, `verifyChain` |
| Deploy manifest | `deployManifestSchema`, `crossValidateManifest`, `buildFrontMcpConfigFromManifest`                                        |

`@frontmcp/adapters/skills` is the deprecated name of this package. It still re-exports all of it: the same classes and the same DI tokens, so a project can use both names while it moves.

## Docs

- [Skilled OpenAPI](https://frontmcp.dev/reference/plugins/skilled-openapi): the plugin, and every field of a bundle

## Related packages

- [`@frontmcp/plugin-skilled-openapi`](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi): serves a bundle to the model.
- [`@frontmcp/adapter-openapi`](https://www.npmjs.com/package/@frontmcp/adapter-openapi): one tool per operation of an OpenAPI document, without skills.

## Contributing

Source: [`libs/skill-bundles`](https://github.com/agentfront/frontmcp/tree/main/libs/skill-bundles). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
