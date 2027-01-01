---
name: setup-testing
description: Configure Jest, write unit and E2E tests, and enforce 95%+ coverage for FrontMCP applications
---

# Set Up Testing for FrontMCP Applications

This skill covers testing FrontMCP applications at three levels: unit tests for individual tools/resources/prompts, E2E tests exercising the full MCP protocol, and manual testing with `frontmcp dev`.

## When to Use This Skill

### Must Use

- Writing the first unit test for a new tool, resource, or prompt class
- Setting up Jest configuration and coverage thresholds for a FrontMCP library
- Creating E2E tests that exercise the full MCP protocol via `McpTestClient`

### Recommended

- Adding coverage enforcement to CI for an existing library that lacks thresholds
- Writing authenticated E2E tests with `TestTokenFactory` and `MockOAuthServer`
- Migrating existing `.test.ts` files to the required `.spec.ts` naming convention

### Skip When

- Building a new tool class from scratch (see `create-tool`)
- Creating resources or prompts before you have anything to test (see `create-resource`, `create-prompt`)
- Debugging deployment issues unrelated to test configuration (see `deploy-to-node`, `deploy-to-vercel`)

> **Decision:** Use this skill when you need to configure, write, or run Jest tests for FrontMCP tools, resources, or prompts.

## Testing Standards

FrontMCP requires:

- **95%+ coverage** across statements, branches, functions, and lines
- **All tests passing** with zero failures
- **File naming**: all test files use `.spec.ts` extension (NOT `.test.ts`)
- **E2E test naming**: use `.e2e.spec.ts` suffix
- **Performance test naming**: use `.perf.spec.ts` suffix
- **Playwright test naming**: use `.pw.spec.ts` suffix

## Unit Testing with Jest

### Test File Structure

Place test files next to the source file or in a `__tests__` directory:

```text
src/
  tools/
    my-tool.ts
    __tests__/
      my-tool.spec.ts        # Unit tests
```

### Testing a Tool

Tools extend `ToolContext` and implement `execute()`. Test the execute method by providing mock inputs and verifying outputs match the MCP `CallToolResult` shape. Create the instance with `Object.create(MyTool.prototype)`: the constructor needs the request context the server builds for each call, so `new MyTool()` throws (see `test-tool-unit`).

```typescript
// my-tool.spec.ts
import { MyTool } from '../my-tool';

describe('MyTool', () => {
  let tool: MyTool;

  beforeEach(() => {
    // `new MyTool()` throws: the constructor needs the request context the server builds.
    tool = Object.create(MyTool.prototype);
  });

  it('should return formatted result for valid input', async () => {
    // Mock the context methods the tool calls (`scope` and `auth` are getters: use Object.defineProperty)
    const mockContext = {
      get: jest.fn(),
      tryGet: jest.fn(),
      fail: jest.fn(),
      mark: jest.fn(),
      fetch: jest.fn(),
    };

    Object.assign(tool, mockContext);

    const result = await tool.execute({ query: 'test input' });

    expect(result).toEqual({
      content: [{ type: 'text', text: expect.stringContaining('test input') }],
    });
  });

  it('should handle missing optional parameters', async () => {
    const mockContext = {
      get: jest.fn(),
      tryGet: jest.fn(),
      fail: jest.fn(),
      mark: jest.fn(),
      fetch: jest.fn(),
    };
    Object.assign(tool, mockContext);

    const result = await tool.execute({ query: 'test' });

    expect(result.content).toBeDefined();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('should throw for invalid input', async () => {
    const mockContext = {
      get: jest.fn(),
      tryGet: jest.fn(),
      fail: jest.fn(),
    };
    Object.assign(tool, mockContext);

    await expect(tool.execute({ query: '' })).rejects.toThrow();
  });
});
```

### Testing a Resource

Resources extend `ResourceContext` and implement `execute(uri, params)`. Verify the output matches the MCP `ReadResourceResult` shape. Create the instance from its prototype, as for tools.

```typescript
// my-resource.spec.ts
import { MyResource } from '../my-resource';

describe('MyResource', () => {
  it('should return resource contents', async () => {
    const resource: MyResource = Object.create(MyResource.prototype);
    const result = await resource.execute('resource://item/123', { id: '123' });

    expect(result).toEqual({
      contents: [
        {
          uri: expect.stringMatching(/^resource:\/\//),
          mimeType: 'application/json',
          text: expect.any(String),
        },
      ],
    });
  });
});
```

### Testing a Prompt

Prompts extend `PromptContext` and implement `execute()`. Verify the output matches the MCP `GetPromptResult` shape. Create the instance from its prototype, as for tools.

```typescript
// my-prompt.spec.ts
import { MyPrompt } from '../my-prompt';

describe('MyPrompt', () => {
  it('should return a valid GetPromptResult', async () => {
    const prompt: MyPrompt = Object.create(MyPrompt.prototype);
    const result = await prompt.execute({ topic: 'testing' });

    expect(result).toEqual({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.objectContaining({ type: 'text' }),
        }),
      ]),
    });
  });
});
```

### Testing Error Classes

Always verify error classes with `instanceof` checks and error codes:

```typescript
import { MCP_ERROR_CODES, ResourceNotFoundError } from '@frontmcp/sdk';

describe('ResourceNotFoundError', () => {
  it('should be instanceof ResourceNotFoundError', () => {
    const error = new ResourceNotFoundError('test://resource');
    expect(error).toBeInstanceOf(ResourceNotFoundError);
    expect(error.mcpErrorCode).toBe(MCP_ERROR_CODES.RESOURCE_NOT_FOUND);
  });

  it('should produce correct JSON-RPC error', () => {
    const error = new ResourceNotFoundError('test://resource');
    const rpc = error.toJsonRpcError();
    expect(rpc.code).toBe(-32002);
    expect(rpc.data).toEqual({ uri: 'test://resource' });
  });
});
```

### Testing Constructor Validation

Always test that constructors throw on invalid input:

```typescript
describe('MyService constructor', () => {
  it('should throw when required config is missing', () => {
    expect(() => new MyService({})).toThrow();
  });

  it('should accept valid config', () => {
    const service = new MyService({ endpoint: 'https://example.com' });
    expect(service).toBeDefined();
  });
});
```

## E2E Testing with @frontmcp/testing

The `@frontmcp/testing` library provides a full E2E testing framework with a test client, server lifecycle management, custom matchers, and fixture utilities.

### Key Exports from @frontmcp/testing

```typescript
import {
  AuthHeaders,
  BaselineStore,
  DefaultInterceptorChain,
  // Interceptors & mocking
  DefaultMockRegistry,
  expect,
  httpMock,
  httpResponse,
  interceptors,
  LeakDetector,
  // Assertions & matchers
  McpAssertions,
  // Low-level client
  McpClient,
  mcpMatchers,
  McpStdioClientTransport,
  // Manual client API
  McpTestClient,
  McpTestClientBuilder,
  MetricsCollector,
  MockAPIServer,
  MockCimdServer,
  MockOAuthServer,
  mockResponse,
  // Performance testing
  perfTest,
  RegressionDetector,
  ReportGenerator,
  // Primary API (fixture-based)
  test,
  // Server management
  TestServer,
  // Auth testing
  TestTokenFactory,
  TestUsers,
} from '@frontmcp/testing';
```

### Install the Testing Package

```bash
yarn add -D @frontmcp/testing
```

### Fixture-Based E2E Tests (Recommended)

The fixture API manages server lifecycle automatically:

```typescript
// my-server.e2e.spec.ts
import { expect, test } from '@frontmcp/testing';

test.use({
  server: './src/main.ts',
  port: 3003,
});

test('server exposes expected tools', async ({ mcp }) => {
  // Every page: `list()` follows `nextCursor`, so this holds past 40 tools too.
  const tools = await mcp.tools.list();
  expect(tools).toContainTool('create_record');
  expect(tools).toContainTool('delete_record');
});

test('create_record tool returns success', async ({ mcp }) => {
  const result = await mcp.tools.call('create_record', {
    name: 'Test Record',
    type: 'example',
  });

  expect(result).toBeSuccessful();
  expect(result).toHaveTextContent('created');
});

test('reading a resource returns valid content', async ({ mcp }) => {
  const result = await mcp.resources.read('config://server-info');

  expect(result.contents).toHaveLength(1);
  expect(result.contents[0]).toHaveProperty('mimeType', 'application/json');
});

test('prompts return well-formed messages', async ({ mcp }) => {
  const result = await mcp.prompts.get('summarize', { topic: 'testing' });

  expect(result.messages).toBeDefined();
  expect(result.messages.length).toBeGreaterThan(0);
});
```

### Manual Client E2E Tests

For more control, use `McpTestClient` and `TestServer` directly:

> **Note:** `TestServer.start({ command })` accepts any command that boots your server — your `dev` npm script, the built artifact (e.g. `node dist/node/<name>.bundle.js`), or `npx tsx src/main.ts` for unbuilt sources. The example below uses `npx tsx`; substitute whatever you use to start the server in development.

```typescript
// advanced.e2e.spec.ts
// Real API: libs/testing/src/server/test-server.ts:101 (TestServer.start),
// libs/testing/src/client/mcp-test-client.builder.ts (McpTestClient.create),
// libs/testing/src/client/mcp-test-client.types.ts:55 (TestTransportType = 'sse' | 'streamable-http')
import { McpTestClient, TestServer } from '@frontmcp/testing';

describe('Advanced E2E', () => {
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx src/main.ts',
      port: 3004,
    });

    client = await McpTestClient.create({ baseUrl: server.info.baseUrl })
      .withTransport('streamable-http')
      .buildAndConnect();
  });

  afterAll(async () => {
    await client.disconnect();
    await server.stop();
  });

  it('should list tools after initialization', async () => {
    const tools = await client.tools.list();
    expect(tools.length).toBeGreaterThan(0);
  });

  it('should handle tool errors gracefully', async () => {
    const result = await client.tools.call('nonexistent_tool', {});
    expect(result).toBeError();
  });
});
```

### Testing with Authentication

`test.use()` takes no issuer or audience: its `auth` only says what the server's auth is. A server that verifies tokens with `JWT_SECRET` gets it through `env`, and the `auth` fixture then signs its tokens with the same secret, for that server. The tokens name the server (`frontmcp_server`, its `info.name`), which the fixture reads from `GET /health`; for a server with `health: { enabled: false }`, set `serverName` in `test.use()`. A `TestTokenFactory` of your own with `hmacSecret` takes `serverName` too.

```typescript
import { expect, test } from '@frontmcp/testing';

test.use({
  server: './src/main.ts',
  port: 3005,
  env: { JWT_SECRET: 'a-test-secret-of-at-least-32-bytes' },
});

test('authenticated tool call succeeds', async ({ mcp, auth }) => {
  const token = await auth.createToken({ sub: 'user-123', scopes: ['tools:read'] });
  await mcp.authenticate(token);

  const result = await mcp.tools.call('get_user_profile', {});
  expect(result).toBeSuccessful();
});

test('a token with a bad signature is rejected', async ({ mcp, auth }) => {
  await expect(mcp.authenticate(auth.createInvalidToken({ sub: 'user-123' }))).rejects.toThrow();
});
```

### Testing MCP Events

`client.events` lists event types and subscribes to them (see `create-event`, "Subscribing From a Client"): by push
over Streamable HTTP, by poll over HTTP+SSE or when asked, and by webhook with a `WebhookReceiver`:

```typescript
import { McpTestClient, WebhookReceiver } from '@frontmcp/testing';

it('delivers order.created by webhook', async () => {
  // Webhook delivery needs a signed-in caller, so `server` verifies tokens from `tokenFactory` (a TestTokenFactory
  // served by a MockOAuthServer; a public server offers no webhook mode). Its callbacks are on 127.0.0.1, which needs
  // events.webhook.unsafeAllowLocalCallbacks on the server.
  const token = await tokenFactory.createTestToken({ sub: 'ada' });
  const receiver = new WebhookReceiver();
  const { url } = await receiver.start();
  let client: McpTestClient | undefined;
  try {
    client = await McpTestClient.create({ baseUrl: server.info.baseUrl, auth: { token } })
      .withEvents({ webhook: { url, receiver: receiver.eventReceiver } })
      .buildAndConnect();

    const subscription = await client.events.subscribe('order.created', {}, { delivery: 'webhook' });
    await client.tools.call('place-order', { orderId: 'o-1' });
    const { value } = await subscription[Symbol.asyncIterator]().next();

    expect(subscription.mode).toBe('webhook');
    expect(value?.data).toMatchObject({ orderId: 'o-1' });
  } finally {
    await client?.disconnect(); // cancels the subscription, which sends events/unsubscribe
    await receiver.stop();
  }
});
```

`WebhookReceiver` records every request (`requests`, `verifications()`, `deliveries()`, `waitForDeliveries()`), and
`failNext(count, status)` answers the next `count` deliveries with `status`; verification challenges are not affected.
With `secrets`, or a secret an events client registered, it checks signatures through the SDK's
`createEventWebhookReceiver`, and only a delivery whose signature verifies counts as failed; without any, it checks
nothing and answers `200`, or the pending `failNext` status for a delivery.

### Servers that serve MCP somewhere other than `/`

A server configured with `http: { entryPath: '/mcp' }` serves MCP at `/mcp`, and the test client follows it:

```typescript
test.use({
  server: './src/main.ts',
  entryPath: '/mcp',
});
```

You usually do not need to set this: when the client's first request 404s and the server reports where it does serve MCP (`{"error":"Not Found","entryPaths":["/mcp"]}`), the client reconnects there on its own, and a failure names the reported paths instead of a bare `HTTP 404`. `entryPath` applies to the MCP endpoint only — OAuth and discovery endpoints stay at the server root.

`baseUrl` may also be supplied alongside `server` to override the booted server's own URL (for a proxy, or a different host than it binds).

### Scoping config, parameterised tests, ports and restarts

- `test.use()` is scoped to the `describe` block it is called in. Nested blocks merge over outer ones (`env` key by key); each distinct configuration gets its own server, stopped by the block that configured it. At file level it applies to the whole file.
- The `env` object is read when the server starts, so a `beforeAll` may fill in values known only later (e.g. the port of an upstream `TestServer` it started).
- `test.beforeEach` / `test.afterEach` callbacks that take a parameter get the test's fixtures, Playwright-style — the **same** `mcp` / `server` / `auth` as the test. `beforeEach` runs outer blocks first, `afterEach` inner blocks first, and fixtures are torn down after the last `afterEach`. A callback without parameters is a plain Jest hook; `test.beforeAll` / `test.afterAll` never receive fixtures. Jest's `done` style is not supported on `test.beforeEach` / `test.afterEach`.

```typescript
test.beforeEach(async ({ mcp }) => {
  await mcp.tools.call('reset_state', {});
});
```

- `transport: 'sse'` (in `test.use()` or `server.createClient()`) uses the legacy HTTP+SSE transport: `GET <entryPath>/sse`, messages POSTed to the endpoint the server names, responses read from the stream. A message endpoint on another origin than the one it connected to fails the connection instead of being posted to. The server must enable it (`transport: { protocol: { legacy: true } }`); otherwise connecting fails with the HTTP status. Against a default (public) server it connects with the anonymous token, without `publicMode: true`.
- `port: 0` (or omitting `port`) picks any free port. Ports are reserved with a cross-process lock, so parallel Jest workers do not collide.
- `auth: { mode, type }` reaches the server process as `FRONTMCP_TEST_AUTH_MODE` / `FRONTMCP_TEST_AUTH_TYPE`; `mode: 'public'` also keeps the `mcp` client anonymous.
- `logLevel` reaches the server process as `FRONTMCP_LOG_LEVEL`, its log level unless its `logging.level` is set; `'debug'` also prints the server's command and output. Up to 1.9.2 only `'debug'` did anything.
- `mcpLogLevel` is the level of the log messages (`notifications/message`) the clients ask the server for: `'debug'` (every message) by default, `false` for none. It isn't the server's own log level, which is `logLevel`.
- `protocolVersion` is the MCP protocol version the clients speak: `'2025-06-18'` by default, or `'2026-07-28'`, which is stateless (`server/discover` instead of `initialize`, no session). `server.createClient({ protocolVersion })` overrides it for one client. See [Protocol Versions](test-e2e-handler.md#protocol-versions).
- `test.each` / `test.describe.each` pass the row values to the callback (fixtures first for `test.each`):

```typescript
test.each([
  ['read', 1],
  ['write', 2],
])('scope %s', async ({ mcp }, scope, level) => {
  expect(mcp.isConnected()).toBe(true);
});
```

- A time limit in ms after the function, as in Jest, replaces `testTimeout` for that test: `test('imports a large file', async ({ mcp }) => { … }, 120_000)`. `test.each`, `test.only` and `test.skip` take one too.
- `server.info.pid` is the pid of the process that listens on the port. `server.restart()` reconnects `mcp` and every client made with `server.createClient()`.
- `mcp.logs` holds the log notifications the client received; `server.getLogs()` holds the server process output. They are different sources.
- `mcp.intercept.failMethod(method, message)` makes matching calls reject with `message`; the returned function removes it.
- `httpMock` patches `fetch` in the test process only (see above) and `interceptor.restore()` puts the original `fetch` back.

### Gating a block on credentials

`test.skip(condition, reason)` is the Playwright signature and skips every test registered after it in the enclosing block:

```typescript
const hasCredentials = Boolean(process.env.TWILIO_ACCOUNT_SID);

test.describe('against the live API', () => {
  test.skip(!hasCredentials, 'credentials not set');

  test('looks up a carrier', async ({ mcp }) => {
    // ...
  });
});
```

A nested `test.describe` inherits an outer skip. The `(name, fn)` form still skips a single named test. `frontmcp test` loads `.env` / `.env.local`, so a credential in `.env` reaches the condition above.

## Custom MCP Matchers

`@frontmcp/testing` provides Jest matchers tailored for MCP responses. Import `expect` from `@frontmcp/testing` instead of from Jest:

```typescript
import { expect } from '@frontmcp/testing';
```

| Matcher                                 | Asserts                                                                                                                                           |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toContainTool(name)`                   | Tools list includes a tool with the given name                                                                                                    |
| `toContainResource(uri)`                | Resources list includes a resource with the given URI                                                                                             |
| `toContainPrompt(name)`                 | Prompts list includes a prompt with the given name                                                                                                |
| `toBeSuccessful()`                      | Tool call result is not an error                                                                                                                  |
| `toBeError(code?)`                      | Result is an error; a string code matches `_meta.code` (`'INVALID_INPUT'`), a number matches a JSON-RPC error code                                |
| `toHaveTextContent(text)`               | Result contains text content matching the string                                                                                                  |
| `toHaveMimeType(mime)`                  | Resource content has the expected MIME type                                                                                                       |
| `toPassOutputSchemaWhole(outputSchema)` | A tool's answer matches its `outputSchema` (Zod schema or raw shape) and has no undeclared key the server would strip; the failure names the keys |

## Running Tests with Nx

FrontMCP uses Nx as its build system. Run tests with these commands:

```bash
# Run all tests for a specific library
nx test sdk

# Run tests for a specific file
nx test my-app --testFile=src/tools/__tests__/my-tool.spec.ts

# Run all tests across the monorepo
nx run-many -t test

# Run with coverage
nx test sdk --coverage

# Run only E2E tests (by pattern)
nx test sdk --testPathPattern='\.e2e\.spec\.ts$'

# Run a single test by name
nx test sdk --testNamePattern='should return formatted output'
```

## Jest Configuration

Each library has its own `jest.config.ts`. Coverage thresholds are enforced per library:

```typescript
// jest.config.ts
export default {
  displayName: 'my-lib',
  preset: '../../jest.preset.js',
  transform: {
    // Must cover `.js` too: `transformIgnorePatterns` only un-ignores a file,
    // the transform still has to match it. An ESM dep's `.js` would otherwise
    // reach Jest untransformed.
    '^.+\\.[tj]sx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
  },
  // ESM-only deps (jose and entities, reached via @frontmcp/sdk) must be transpiled, not
  // ignored. The regex only matches at the last `node_modules/` of a path, so
  // this holds for a root install, one nested under another package (npm) AND
  // pnpm's symlinked store; the character classes cover Windows separators.
  transformIgnorePatterns: ['node_modules[/\\\\](?!.*node_modules[/\\\\])(?!(jose|entities)[/\\\\])'],
  coverageThreshold: {
    global: {
      statements: 95,
      branches: 95,
      functions: 95,
      lines: 95,
    },
  },
};
```

Add further ESM-only packages to the alternation (`(jose|nanoid)`). A plain
`node_modules/(?!(jose)/)` silently breaks under pnpm: the real path is
`node_modules/.pnpm/jose@6.2.3/node_modules/jose/...`, the unanchored regex
matches at the first `node_modules/`, and the run fails with
`SyntaxError: Unexpected token 'export'` (from Jest 30.5, `Must use import to load ES Module`). The same happens when npm nests a
version under another package (`node_modules/@frontmcp/uipack/node_modules/entities/...`),
which is why the pattern only matches at the last `node_modules/`.

In standalone projects driven by `frontmcp test`, prefer `test.esmPackages` in
`frontmcp.config.ts` — the injected config already carries the pattern above,
and already transpiles `jose`, `@noble/hashes` and `@noble/ciphers` (CodeCall).
`frontmcp test` does not set `NODE_OPTIONS=--experimental-vm-modules` (it would make Jest
load ESM natively and bypass these transforms); use Jest 30 (what `frontmcp create` scaffolds).
A server created inside the test process (`FrontMcpInstance.createHandler()`, `createDirect()`,
`create()`) works without the flag too. `@frontmcp/testing` brings `@swc/jest` and `@swc/core`, so a
bare project needs only `@frontmcp/testing` and `jest` installed:

```typescript
// frontmcp.config.ts
import { defineConfig } from 'frontmcp';

export default defineConfig({
  name: 'my-server',
  deployments: [{ target: 'node' }],
  test: { esmPackages: ['nanoid'] },
});
```

A project with its own `jest.config` loses `test.esmPackages`, `test.testMatch` and `test.timeoutMs`, because
`frontmcp test` then runs that config as is. Start it from `preset: '@frontmcp/testing'` to keep the injected
defaults: the same `@swc/jest` transform (no `ts-jest` needed), the same discovery (`src/**/*.spec.ts(x)`,
`__tests__/**/*.spec.ts(x)`, `e2e/**/*.e2e.spec.ts(x)`), the same 60-second timeout, and the same
`transformIgnorePatterns` for `jose`, `@noble/hashes` and `@noble/ciphers`. Setting `testMatch` or
`transformIgnorePatterns` replaces the preset's list rather than extending it, so copy its entries into yours.
Name the package, `'@frontmcp/testing'`, not `'@frontmcp/testing/jest-preset'`: Jest looks for `jest-preset.js`
under the name it is given.

For unit tests, start from `preset: '@frontmcp/testing/jest-preset-unit'`. It shares the transform and the
`jose` / `@noble/*` patterns above, keeps Jest's default 5-second timeout, registers no setup file (add
`@frontmcp/testing/setup` to `setupFilesAfterEnv` to use the MCP matchers), and runs every `*.spec.ts(x)` except
`.e2e.spec`, `.perf.spec` and `.pw.spec` files. It also fits a CommonJS project that compiles its TypeScript with
`ts-jest`: without it, the first auth path that loads `jose` fails with `SyntaxError: Unexpected token 'export'` (from Jest 30.5, `Must use import to load ES Module`).
Set the ts-jest transform for `.ts` only, so the preset's transform still compiles those packages:

```javascript
// jest.config.js
module.exports = {
  preset: '@frontmcp/testing/jest-preset-unit',
  transform: { '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }] },
};
```

## Manual Testing with frontmcp dev

For interactive development and manual testing, use the CLI:

```bash
# Start the dev server with hot reload
frontmcp dev

# Start on a specific port
frontmcp dev --port 4000

# The dev server exposes your MCP server over Streamable HTTP
# Connect any MCP client (Claude Desktop, cursor, etc.) to test interactively
```

This is useful for:

- Verifying tool behavior with a real AI client
- Testing the full request/response cycle
- Debugging issues that are hard to reproduce in automated tests
- Validating authentication flows end-to-end

## Cleanup Before Committing

Always run the unused import cleanup script on changed files:

```bash
# Remove unused imports from files changed vs main
node scripts/fix-unused-imports.mjs

# Custom base branch
node scripts/fix-unused-imports.mjs feature/my-branch
```

## Testing Patterns Summary

| What to Test             | How                                               | File Suffix     |
| ------------------------ | ------------------------------------------------- | --------------- |
| Tool execute logic       | Unit test with mock context                       | `.spec.ts`      |
| Resource read logic      | Unit test with mock params                        | `.spec.ts`      |
| Prompt output shape      | Unit test verifying GetPromptResult               | `.spec.ts`      |
| Full MCP protocol flow   | E2E with McpTestClient                            | `.e2e.spec.ts`  |
| Error handling           | Unit test verifying specific error classes/codes  | `.spec.ts`      |
| Plugin behavior          | Unit test providers + integration via test server | `.spec.ts`      |
| Performance regression   | Perf tests with MetricsCollector                  | `.perf.spec.ts` |
| Playwright browser tests | UI tests with Playwright                          | `.pw.spec.ts`   |
| Constructor validation   | Unit test verifying throws on invalid input       | `.spec.ts`      |

## Common Patterns

| Pattern          | Correct                                                  | Incorrect                                        | Why                                                                            |
| ---------------- | -------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------ |
| Test file naming | `my-tool.spec.ts`, `my-tool.e2e.spec.ts`                 | `my-tool.test.ts`, `my-tool.test.tsx`            | Nx and Jest configs only recognize `.spec.ts` convention                       |
| Test description | `'should return formatted output for valid input'`       | `'PT-001: test formatted output'`                | Descriptive names; no ID prefixes                                              |
| Mock types       | `const ctx = { scope: { get: jest.fn() } } as unknown`   | `const ctx: any = { scope: { get: jest.fn() } }` | Strict TypeScript; avoid `any` in mocks                                        |
| Error assertion  | `expect(err).toBeInstanceOf(ResourceNotFoundError)`      | `expect(() => ...).toThrow()`                    | Verify the exact error class and MCP error code, not just that something threw |
| Constructor test | Always test `new MyService({})` throws on invalid config | Skip constructor validation                      | Catches misconfiguration early; required for 95% branch coverage               |
| E2E test imports | `import { test, expect } from '@frontmcp/testing'`       | `import { expect } from '@jest/globals'`         | `@frontmcp/testing` provides MCP-specific matchers like `toContainTool()`      |
| Coverage check   | `nx test my-lib --coverage` before push                  | Push without coverage check                      | CI enforces 95% thresholds; catch failures locally first                       |

## Verification Checklist

### Configuration

- [ ] Jest config exists with `coverageThreshold` set to 95% for all metrics
- [ ] `tsconfig.spec.json` exists and extends the base tsconfig
- [ ] `@frontmcp/testing` is installed as a dev dependency for E2E tests
- [ ] Test files use `.spec.ts` (unit), `.e2e.spec.ts` (E2E), or `.perf.spec.ts` (perf) extension

### Unit Tests

- [ ] Each tool's `execute()` method is tested with valid and invalid inputs
- [ ] Each resource's `execute(uri, params)` method is tested and output matches `ReadResourceResult` shape
- [ ] Each prompt's `execute()` method is tested and output matches `GetPromptResult` shape
- [ ] Constructor validation tests verify throws on invalid config
- [ ] Error classes are verified with `instanceof` checks and `mcpErrorCode` assertions

### E2E Tests

- [ ] Fixture-based tests use `test.use({ server, port })` for server lifecycle
- [ ] Tools appear in `tools/list` response via `toContainTool()` matcher (`mcp.tools.list()` and the other `list()` calls return every page, so no cursor handling is needed)
- [ ] Tool calls return expected results via `toBeSuccessful()` matcher
- [ ] Authenticated tests use `TestTokenFactory` and verify rejection without token

### CI Integration

- [ ] `nx test <lib> --coverage` passes locally with 95%+ on all metrics
- [ ] Unused imports are cleaned via `node scripts/fix-unused-imports.mjs`
- [ ] No TypeScript warnings in test files

## Troubleshooting

| Problem                                      | Cause                                                   | Solution                                                                                              |
| -------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Jest cannot find test files                  | Files use `.test.ts` instead of `.spec.ts`              | Rename to `.spec.ts`; Nx test runner only picks up `.spec.ts` by default                              |
| Coverage below 95% threshold                 | Untested branches or constructor paths                  | Run `nx test <lib> --coverage` and check the HTML report for uncovered lines                          |
| E2E test times out on `TestServer.start()`   | Server entrypoint fails to start or wrong port          | Verify `server` path and `port` in `test.use()`; check server logs for startup errors                 |
| `toContainTool` matcher not found            | Using `expect` from Jest instead of `@frontmcp/testing` | Import `expect` from `@frontmcp/testing` to get MCP-specific matchers                                 |
| `McpTestClient.create()` connection refused  | Test server not running or wrong `baseUrl`              | Ensure `TestServer.start()` completes before creating client; verify port matches                     |
| Istanbul shows 0% coverage for async methods | TypeScript compilation source-map mismatch              | Known issue with `ts-jest` and certain async patterns; check `tsconfig.spec.json` source-map settings |
| Auth E2E test returns 401 unexpectedly       | Token not set or expired                                | Call `await mcp.authenticate(token)` before the tool call; use `auth.createToken()` with valid claims |

## Examples

| Example                                                                                         | Level        | Description                                                                                                                                       |
| ----------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`fixture-based-e2e-test`](../examples/setup-testing/fixture-based-e2e-test.md)                 | Advanced     | Write E2E tests using the fixture API from `@frontmcp/testing` that manages server lifecycle automatically and uses MCP-specific custom matchers. |
| [`jest-config-with-coverage`](../examples/setup-testing/jest-config-with-coverage.md)           | Basic        | Set up a Jest configuration file that enforces 95%+ coverage across all metrics for a FrontMCP library.                                           |
| [`unit-test-tool-resource-prompt`](../examples/setup-testing/unit-test-tool-resource-prompt.md) | Intermediate | Write unit tests for the three core MCP primitives, verifying that outputs match the expected MCP response shapes.                                |

> See all examples in [`examples/setup-testing/`](../examples/setup-testing/)

## Reference

- [Testing Documentation](https://frontmcp.dev/reference/testing)
- Related skills: `create-tool`, `create-resource`, `create-prompt`, `setup-project`, `nx-workflow`
