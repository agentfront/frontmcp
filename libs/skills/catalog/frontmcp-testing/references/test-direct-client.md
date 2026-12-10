---
name: test-direct-client
description: In-memory testing with create() and connectOpenAI/connectClaude without HTTP overhead
---

# Testing with Direct Client (No HTTP)

Use `create()` for an in-memory `DirectMcpServer` and `connectOpenAI()` / `connectClaude()` for an in-memory `DirectClient` with platform-specific tool formatting. None of these start an HTTP server — they wire client and server through an in-memory transport.

A `DirectClient` (`connect()`, `connectOpenAI()`, `connectClaude()` and the other `connect*()`, and `server.connect()` on a `create()` server) is an MCP client: it needs `@modelcontextprotocol/client`, an optional peer that `@frontmcp/sdk` does not install. `@frontmcp/testing` depends on it, so a project with `@frontmcp/testing` has it; otherwise install it: `npm i -D @modelcontextprotocol/client`. Without it, the first `connect*()` fails with an error that names the package to install. Tests that only call `create()`'s server (`callTool()`, `listTools()` and the rest) need nothing.

Real API references:

- `create(config)` — `libs/sdk/src/direct/create.ts`. Returns `DirectMcpServer` with `listTools`, `callTool`, `listResources`, `readResource`, `listPrompts`, `getPrompt`, `dispose`.
- `connectOpenAI(config, options?)` / `connectClaude(config, options?)` — `libs/sdk/src/direct/connect.ts:159` / `:200`. Both take a `FrontMcpConfigInput` (decorated `@FrontMcp` class or config object) and return a `DirectClient`. There is no `serve` field; the in-memory transport is always used.
- Tools are class-based using the `@Tool` decorator (`libs/sdk/src/index.ts` — there is no `tool()` factory function).

```typescript
// direct-client.spec.ts
import { App, connectOpenAI, create, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'add',
  description: 'Add numbers',
  inputSchema: { a: z.number(), b: z.number() },
  outputSchema: { sum: z.number() },
})
class AddTool extends ToolContext {
  async execute(input: { a: number; b: number }) {
    return { sum: input.a + input.b };
  }
}

@App({ name: 'test-app', tools: [AddTool] })
class TestApp {}

@FrontMcp({ info: { name: 'test', version: '1.0.0' }, apps: [TestApp] })
class TestServerConfig {}

describe('Direct Client Testing', () => {
  it('calls tools via create() with a flat config', async () => {
    const server = await create({
      info: { name: 'test', version: '1.0.0' },
      tools: [AddTool],
      cacheKey: 'test-direct',
    });

    const result = await server.callTool('add', { a: 2, b: 3 });
    // execute() returns { sum: 5 }; the framework wraps it as a CallToolResult.
    expect(result.structuredContent).toEqual({ sum: 5 });

    await server.dispose();
  });

  it('returns OpenAI-formatted tools', async () => {
    const client = await connectOpenAI(TestServerConfig);

    const tools = await client.listTools();
    // OpenAI format: [{ type: 'function', function: { name, parameters } }]
    expect(tools[0].type).toBe('function');
    expect(tools[0].function.name).toBe('add');

    await client.close();
  });

  it('returns Claude-formatted tools', async () => {
    const client = await connectClaude(TestServerConfig);

    const tools = await client.listTools();
    // Claude format: [{ name, description, input_schema }]
    expect(tools[0].name).toBe('add');
    expect(tools[0].input_schema).toBeDefined();

    await client.close();
  });
});
```

A `DirectClient` also subscribes to MCP Events: `client.events.subscribe(name, args)` uses push over the in-memory
connection when the event offers it, else poll, and yields the occurrences a tool publishes (see `create-event`,
"Subscribing From a Client").

To check what the server holds, read `server.scope`, the read-only `ScopeEntry` the server serves (no cast needed):
`server.scope.events?.listSubscriptions()` lists its subscriptions (see `create-event`, "Listing subscriptions"),
and `server.scope.events?.outbox` its pending webhook deliveries. It is set on every server `create()` returns, and
required on the `DirectMcpServer` type, so a test double or wrapper that implements the interface provides one: a
wrapper returns its base server's (`get scope() { return base.scope; }`), and a double that never reads it can pass a
stub (`scope: {} as unknown as DirectMcpServer['scope']`). Up to 1.13 it was optional on the type.

```typescript
// reportReady is offered by poll and has an onSubscribe, so the server keeps a lease for each poll subscription
const server = await create({ info: { name: 'reports', version: '1.0.0' }, eventDefinitions: [reportReady] });
const client = await server.connect({ session: { id: 'spec', user: { sub: 'ada' } } });
const subscription = await client.events.subscribe('report.ready', { team: 'ops' });

const listed = (await server.scope.events?.listSubscriptions('report.ready')) ?? [];
expect(listed).toEqual([expect.objectContaining({ mode: 'poll', arguments: { team: 'ops' } })]);
await subscription.cancel();
```

## Upgrading to 1.14

- **`DirectMcpServer.scope` is required on the type.** 1.13.2 added the read-only getter as optional, so test doubles
  that implement `DirectMcpServer` kept compiling; in 1.14 an object typed as `DirectMcpServer` without a `scope` is a
  compile error (`Property 'scope' is missing`). Give a test double a `scope` (a stub when the test never reads it),
  and have a wrapper return its base server's. A double built with a cast (`{ callTool } as unknown as
DirectMcpServer`) still compiles. Code that read `server.scope?.` can drop the `?`. `createWrappedServer()` in
  `@frontmcp/react` now forwards the base server's `scope`; up to 1.13 the wrapped server had none.

## Examples

| Example                                                                                    | Level        | Description                                                                                                                   |
| ------------------------------------------------------------------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| [`basic-create-test`](../examples/test-direct-client/basic-create-test.md)                 | Basic        | Test tools in-memory without any HTTP overhead using the `create()` function from `@frontmcp/sdk`.                            |
| [`openai-claude-format-test`](../examples/test-direct-client/openai-claude-format-test.md) | Intermediate | Verify that tools are returned in the correct format for OpenAI and Claude clients using `connectOpenAI` and `connectClaude`. |

> See all examples in [`examples/test-direct-client/`](../examples/test-direct-client/)
