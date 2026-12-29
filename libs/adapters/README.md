# @frontmcp/adapters

**Deprecated in 2.0.** Its two parts are packages of their own, so install the one you use:

- [`@frontmcp/adapter-openapi`](https://www.npmjs.com/package/@frontmcp/adapter-openapi) has `OpenapiAdapter`, which gives your app one tool per operation of an OpenAPI document.
- [`@frontmcp/skill-bundles`](https://www.npmjs.com/package/@frontmcp/skill-bundles) has the skill bundle tools and the skill audit log.

`@frontmcp/adapters` still works in 2.0: it installs both and re-exports them.

[![npm](https://img.shields.io/npm/v/@frontmcp/adapters.svg)](https://www.npmjs.com/package/@frontmcp/adapters) [![License](https://img.shields.io/npm/l/@frontmcp/adapters.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Move to the new packages

```bash
npm uninstall @frontmcp/adapters
npm install @frontmcp/adapter-openapi  # if you import OpenapiAdapter or its helpers
npm install @frontmcp/skill-bundles    # if you import from @frontmcp/adapters/skills
```

Then change the imports. The names stay the same:

| Old import                   | New import                  |
| ---------------------------- | --------------------------- |
| `@frontmcp/adapters`         | `@frontmcp/adapter-openapi` |
| `@frontmcp/adapters/openapi` | `@frontmcp/adapter-openapi` |
| `@frontmcp/adapters/skills`  | `@frontmcp/skill-bundles`   |

You can move one file at a time: both names give the same classes and the same DI tokens.

## Docs

- [OpenAPI adapter](https://frontmcp.dev/reference/adapters/openapi): every option, credentials, transforms and spec polling
- [`@Adapter`](https://frontmcp.dev/reference/sdk/adapter): writing an adapter of your own

## Contributing

Source: [`libs/adapters`](https://github.com/agentfront/frontmcp/tree/main/libs/adapters). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
