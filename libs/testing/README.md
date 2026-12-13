# @frontmcp/testing

End-to-end tests for FrontMCP servers. It starts your server, gives each test `mcp`, an MCP client connected to it, and adds matchers like `toBeSuccessful()` and `toContainTool()` to `expect`. Tests run under Jest, with `frontmcp test` or your own Jest configuration. It also has the pieces to build tests of your own: a JSON Web Token (JWT) factory, mock OAuth and API servers, HTTP mocking and request interceptors.

[![npm](https://img.shields.io/npm/v/@frontmcp/testing.svg)](https://www.npmjs.com/package/@frontmcp/testing) [![License](https://img.shields.io/npm/l/@frontmcp/testing.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install -D @frontmcp/testing jest tsx
```

Requires Node.js 24 or later, and `@frontmcp/sdk` in the project (a peer dependency, as is `@frontmcp/lazy-zod`, which comes with the SDK). `jest` (29 or 30) runs the tests, and `@jest/globals`, which comes with it, provides `expect`; both are optional peers so that the token factory and mock servers work outside Jest. The library starts your server with `tsx`. `@swc/jest`, which compiles the tests, is installed with the package.

## Usage

```ts
// e2e/tickets.e2e.spec.ts
import { expect, test } from '@frontmcp/testing';

test.use({ server: './src/main.ts' });

test('server exposes tools', async ({ mcp }) => {
  const tools = await mcp.tools.list();
  expect(tools).toContainTool('search_tickets');
});

test('tool execution works', async ({ mcp }) => {
  const result = await mcp.tools.call('search_tickets', { query: 'log' });
  expect(result).toBeSuccessful();
  expect(result.json()).toEqual({ tickets: [{ id: 'T-1', title: 'Cannot log in' }] });
});
```

```bash
npx frontmcp test
```

`frontmcp test` (from the [`frontmcp`](https://www.npmjs.com/package/frontmcp) CLI) runs `src/**/*.spec.ts`, `__tests__/**/*.spec.ts` and `e2e/**/*.e2e.spec.ts` with a Jest configuration it generates. With a `jest.config.*` of your own, start from one of the [Jest presets](#jest-presets). The server starts when the first test that needs it runs, and tests with the same `test.use()` options share it.

## Jest presets

| Preset                                         | Use it for                                                                                                                                                                                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preset: '@frontmcp/testing'`                  | The configuration `frontmcp test` generates: unit and e2e specs, a 60-second timeout, and the matchers registered through `@frontmcp/testing/setup`                                                                                                 |
| `preset: '@frontmcp/testing/jest-preset-unit'` | Unit tests, in a CommonJS project too: Jest's default 5-second timeout, no setup file, and every `*.spec.ts(x)` except `*.e2e.spec`, `*.perf.spec` and `*.pw.spec` files. Add `@frontmcp/testing/setup` to `setupFilesAfterEnv` to use the matchers |

Both compile TypeScript and TSX with `@swc/jest`, and both compile `jose`, `entities`, `@noble/hashes` and `@noble/ciphers`, ESM-only packages the SDK loads, which Jest's CommonJS runtime otherwise fails on with `SyntaxError: Unexpected token 'export'` (from Jest 30.5, `Must use import to load ES Module`). To compile your TypeScript with `ts-jest`, set a transform for `.ts` only, so the preset still compiles those packages:

```js
// jest.config.js
module.exports = {
  preset: '@frontmcp/testing/jest-preset-unit',
  transform: { '^.+\\.tsx?$': 'ts-jest' },
};
```

`testMatch` and `transformIgnorePatterns` of your own replace the preset's lists, so copy its entries into yours.

## Fixtures

| Fixture  | Description                                                                                                                                                     |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp`    | A client connected to the server, new for each test: `tools`, `resources`, `prompts`, raw requests, notifications and logs                                      |
| `server` | The running server: `info` (`baseUrl`, `port`, `pid`), `createClient()`, `createClientBuilder()`, `restart()`, `getLogs()`, `clearLogs()`                       |
| `auth`   | Makes JWTs: `createToken()`, `createExpiredToken()`, `createInvalidToken()`, `users` (`admin`, `user`, `readOnly`), `getJwks()`, `getIssuer()`, `getAudience()` |

`test.beforeEach()` and `test.afterEach()` receive the same fixtures when their callback takes a parameter.

## Matchers

**Tools**: `toContainTool`, `toBeSuccessful`, `toBeError`, `toHaveTextContent`, `toHaveImageContent`, `toHaveResourceContent`, `toPassOutputSchemaWhole`, `toRequireUpload`

**Resources**: `toContainResource`, `toContainResourceTemplate`, `toHaveMimeType`

**Prompts**: `toContainPrompt`, `toHaveMessages`

**Protocol**: `toBeValidJsonRpc`, `toHaveResult`, `toHaveError`, `toHaveErrorCode`

**Tool UI**: `toHaveRenderedHtml`, `toContainHtmlElement`, `toContainBoundValue`, `toBeXssSafe`, `toHaveWidgetMetadata`, `toHaveCssClass`, `toNotContainRawContent`, `toHaveProperHtmlStructure`

Use them through the `expect` this package exports, which is Jest's `expect` with these matchers typed. `frontmcp test` and the `@frontmcp/testing` preset register them, through `@frontmcp/testing/setup`, which you can add to `setupFilesAfterEnv` yourself.

## Configuration

```ts
import { test } from '@frontmcp/testing';

test.use({
  server: './src/main.ts', // the entry file, run with tsx
  port: 3003, // default: a free port
  transport: 'streamable-http', // or 'sse'
  entryPath: '/mcp', // if the server sets http.entryPath
  publicMode: true, // send no Authorization header, for auth: { mode: 'public' }
  logLevel: 'debug', // the server's own log level
  protocolVersion: '2026-07-28', // default: '2025-06-18'
  mcpLogLevel: 'info', // the log messages the clients ask for; default: 'debug', false for none
  env: { API_KEY: 'test' },
  startupTimeout: 30_000,
});
```

Call `test.use()` at the top of a file to configure every test in it, or inside `test.describe()` to configure that block, which then gets a server of its own. `baseUrl` tests a server that's already running instead of starting one.

## Notifications

A tool's progress and log messages reach `mcp.notifications` by the time `mcp.tools.call()` returns, from a FrontMCP server that sends them on the call's own response (1.11.3 and later). The client asks for every log message unless `mcpLogLevel` says otherwise, and each progress update keeps its `message`.

## Protocol versions

The client speaks MCP `2025-06-18` by default, and any revision up to `2025-11-25` opens a session with `initialize`. With `protocolVersion: '2026-07-28'` it's stateless: it connects with `server/discover`, sends each request with its `_meta` and mirrored headers (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, `Mcp-Param-*`), answers a tool's `this.elicit()` through `input_required` with your `mcp.onElicitation()` handler, and listens for changes with `subscriptions/listen`. `mcp.discover()` sends `server/discover` from a client on any version.

## Files

For a server with the MCP files extension (`@FrontMcp({ files })`), `mcp.tools.callWithFiles(name, args, { file: { data, name, mimeType } })` builds each `FileInput`, sends the call, uploads the bytes to the targets of an `upload_required` answer and sends the retry with its `requestState`; `inline: true` sends a file inline instead. A client that uploads declares the extension: `server.createClientBuilder().withCapabilities({ extensions: { 'io.modelcontextprotocol/files': { upload: {}, download: {} } } })`. `mcp.files.inputOf()`, `mcp.files.upload(target, file)`, `mcp.files.downloadsOf(result)` and `mcp.files.download(target, range)` run the steps one by one, and `toRequireUpload()` checks an `upload_required` answer.

## Testing an HTTP host

A host of your own for `http.hostFactory` (Fastify, Koa, ...) proves it serves FrontMCP correctly with `describeHostConformance`. It serves a FrontMCP server on the host and checks each answer against the one required: routes and params, the query string, JSON and form bodies with the body limit (413), the Host and Origin check (403), CORS, security headers, ETags, 404 and 500 without a stack, `initialize` and `tools/call` over Streamable HTTP and a 2026-07-28 request, an SSE stream that stays open, `fetch` routes, `getRequestListener()` and `stop()`.

```ts
// fastify-host.spec.ts
import { describeHostConformance } from '@frontmcp/testing';

describeHostConformance('fastify', {
  host: (options) => createFastifyHost(options),
  unsupported: { 'compressed-bodies': 'the proxy in front decodes bodies' },
});
```

`host` gets the options FrontMCP resolved for its built-in host (CORS, security, security headers, body limit, timeouts), as the second argument of `http.hostFactory` does. A host may leave out the optional groups `form-bodies`, `compressed-bodies`, `conditional-requests` and `request-listener`: their cases are reported as skipped with the reason, never passed. `deviations: { '<case id>': 'reason' }` skips a case the host answers differently on purpose. `hostConformanceSuite(options)` returns the cases with `start()` and `stop()` for a runner other than Jest.

## Testing on several runtimes

`describeRuntimes` runs one suite against the same server on each runtime you list, under a `describe` named `runtime: <name>`, so a failure names its runtime. Each runtime starts before its tests, and its `client` is an MCP client connected to it.

```ts
// runtimes.spec.ts
import { describeRuntimes } from '@frontmcp/testing';

import { serverConfig } from '../src/server.config';

describeRuntimes(
  ['in-process', 'stdio', 'http', 'workers'],
  {
    path: '/mcp',
    inProcess: { server: { ...serverConfig, serve: false } },
    stdio: { command: 'npx', args: ['tsx', 'src/main.ts'] },
    http: { command: 'npx tsx src/main.ts' },
    workers: { cwd: '.' }, // after `frontmcp build --target cloudflare`
  },
  (runtime) => {
    it('calls a tool', async () => {
      const result = await runtime.client.callTool({ name: 'echo', arguments: { message: 'hi' } });
      expect(result.content).toEqual([{ type: 'text', text: 'Echo: hi' }]);
    });
  },
);
```

| Runtime      | How it runs                                                                             |
| ------------ | --------------------------------------------------------------------------------------- |
| `in-process` | Builds the server in the test process and serves every scope at its path, with no port  |
| `stdio`      | Spawns `command` with `FRONTMCP_STDIO=1` for each client                                |
| `http`       | Starts `command`, which listens on `PORT`, or connects to `url`                         |
| `workers`    | Runs `npx wrangler dev` in `cwd` (or `command`), on a free port; build the Worker first |

`runtime.client` connects without a token. For a server that requires one, set `client` to the connect options, or to a function of the runtime that returns them (it may be async, to sign a token); `client: false` connects none, and the tests call `runtime.connect()` themselves. `runtime.connect({ token })` connects another client that sends `Authorization: Bearer <token>`, on the in-process, HTTP and Workers runtimes. The in-process runtime runs the same HTTP auth flow, so a token is checked there too. On stdio, which has no request headers, `connect({ token })` starts the server process with the token in `FRONTMCP_STDIO_TOKEN`, which a server with `auth.stdio.identity: 'env'` verifies as it would a bearer token. `startRuntime(runtime, options)` returns `connect()` and `stop()` for a runner other than Jest.

## Other exports

| Export                                                  | Use it to                                                                           |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `McpTestClient`, `TestServer`                           | Start a server and connect a client yourself, without the fixtures                  |
| `TestTokenFactory`, `MockOAuthServer`, `MockCimdServer` | Sign tokens, stand in for an OAuth provider, and serve client ID metadata documents |
| `MockAPIServer`, `httpMock`, `httpResponse`             | Answer the HTTP calls your tools make                                               |
| `mockResponse`, `interceptors`                          | Mock or change MCP requests on the `mcp` client                                     |
| `perfTest`, `LeakDetector`, `MetricsCollector`          | Measure memory and time, and find leaks                                             |

`TestTokenFactory` and `MockOAuthServer` are the ones `@frontmcp/auth/testing` exports. Import them from there in a project that needs only a mock identity provider: it brings no SWC, Jest preset or SDK. `new MockOAuthServer(factory, { pkce: 'strict' })` requires S256 PKCE, as OAuth 2.1 servers do. By default it still accepts an authorization request without it, and warns once. `resourceIndicators` issues tokens for the requested `resource` / `audience`, and `users` with a `login_hint` signs in one of several test users. Tokens carry `auth_time`.

## Docs

- [`@frontmcp/testing`](https://frontmcp.dev/reference/testing): `test`, the `mcp` client, result wrappers and running tests
- [Fixtures](https://frontmcp.dev/reference/testing/fixtures): every `test.use()` option, and the `mcp`, `server` and `auth` fixtures
- [Matchers](https://frontmcp.dev/reference/testing/matchers): what each matcher checks
- [Interceptors and HTTP mocking](https://frontmcp.dev/reference/testing/interceptors): `mcp.mock`, `mcp.intercept`, `MockAPIServer` and `httpMock`
- [Testing authentication](https://frontmcp.dev/reference/testing/auth): tokens, mock OAuth servers and signing in
- [Testing your server](https://frontmcp.dev/learn/testing-your-server): a guided introduction

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework the servers under test are built with
- [`frontmcp`](https://www.npmjs.com/package/frontmcp): the CLI, whose `frontmcp test` runs your tests
- [`@frontmcp/observability`](https://www.npmjs.com/package/@frontmcp/observability): has `createTestTracer()` to check the spans a test records

## Contributing

Source: [`libs/testing`](https://github.com/agentfront/frontmcp/tree/main/libs/testing). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
