# @frontmcp/adapters

A meta-package that installs the official FrontMCP adapters and re-exports everything they export. An adapter builds tools from another source when the server starts. There is one today: [`@frontmcp/adapter-openapi`](https://www.npmjs.com/package/@frontmcp/adapter-openapi), whose `OpenapiAdapter` reads an OpenAPI 3 description of a REST API and gives your app one tool per operation. You can install that package on its own instead.

[![npm](https://img.shields.io/npm/v/@frontmcp/adapters.svg)](https://www.npmjs.com/package/@frontmcp/adapters) [![License](https://img.shields.io/npm/l/@frontmcp/adapters.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/adapters @frontmcp/sdk
```

Or only the adapter you use:

```bash
npm install @frontmcp/adapter-openapi @frontmcp/sdk
```

Requires Node.js 24 or later. Keep every `@frontmcp/*` package in your app on the same version.

## Usage

List the result of `OpenapiAdapter.init()` in an app's `adapters`:

```ts
import { OpenapiAdapter } from '@frontmcp/adapters';
import { App } from '@frontmcp/sdk';

@App({
  id: 'petstore',
  name: 'Pet Store',
  adapters: [
    OpenapiAdapter.init({
      name: 'petstore',
      url: 'https://petstore3.swagger.io/api/v3/openapi.json',
      baseUrl: 'https://petstore3.swagger.io/api/v3',
    }),
  ],
})
export class PetStoreApp {}
```

The [`@frontmcp/adapter-openapi` README](https://github.com/agentfront/frontmcp/blob/main/adapters/adapter-openapi/README.md) and [OpenAPI adapter](https://frontmcp.dev/reference/adapters/openapi) document every option.

### Entry points

| Import                       | What it has                                                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@frontmcp/adapters`         | Everything `@frontmcp/adapter-openapi` exports by name: `OpenapiAdapter`, `OpenApiSpecPoller`, and the OpenAPI helpers and types.                              |
| `@frontmcp/adapters/openapi` | The same OpenAPI exports, with `OpenapiAdapter` as the default export too.                                                                                     |
| `@frontmcp/adapters/skills`  | Everything [`@frontmcp/skill-bundles`](https://www.npmjs.com/package/@frontmcp/skill-bundles) exports: the bundle tools of `@frontmcp/plugin-skilled-openapi`. |

`OpenapiAdapter` is the same class through `@frontmcp/adapters`, `@frontmcp/adapters/openapi` and `@frontmcp/adapter-openapi`, and the skill bundle classes and DI tokens are the same through `@frontmcp/adapters/skills` and `@frontmcp/skill-bundles`.

## Docs

- [OpenAPI adapter](https://frontmcp.dev/reference/adapters/openapi): every option, credentials, transforms and spec polling
- [Wrapping an OpenAPI service](https://frontmcp.dev/learn/wrapping-an-openapi-service): a step-by-step guide
- [Pet Store from OpenAPI](https://frontmcp.dev/examples/pet-store-from-openapi): a whole API wrapped and made fit for a model
- [`@Adapter`](https://frontmcp.dev/reference/sdk/adapter): writing an adapter of your own

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework the adapter plugs into.
- [`@frontmcp/adapter-openapi`](https://www.npmjs.com/package/@frontmcp/adapter-openapi): the OpenAPI adapter on its own.
- [`@frontmcp/plugin-skilled-openapi`](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi): for an API too large to list as tools.
- [`@frontmcp/testing`](https://www.npmjs.com/package/@frontmcp/testing): end-to-end tests for the tools an adapter generates.
- [`mcp-from-openapi`](https://www.npmjs.com/package/mcp-from-openapi): the OpenAPI-to-MCP converter underneath.

## Contributing

Source: [`libs/adapters`](https://github.com/agentfront/frontmcp/tree/main/libs/adapters); the adapters themselves live in [`adapters/`](https://github.com/agentfront/frontmcp/tree/main/adapters). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
