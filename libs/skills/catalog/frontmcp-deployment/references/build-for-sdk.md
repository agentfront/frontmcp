---
name: build-for-sdk
description: Build a FrontMCP server as an embeddable library with create() and connect() APIs
---

# Building as an SDK Library

Build your FrontMCP server as an embeddable library that runs without an HTTP server. Use `create()` for flat-config setup or `connect()` for platform-specific tool formatting (OpenAI, Claude, LangChain, Vercel AI).

## When to Use This Skill

### Must Use

- Embedding MCP tools in an existing Node.js application without starting an HTTP server
- Distributing your MCP server as an npm package with CJS + ESM + TypeScript declarations
- Connecting tools to LLM platforms (OpenAI, Claude, LangChain, Vercel AI) via `connect*()` functions

### Recommended

- Running MCP tools in-memory for low-latency, zero-network-overhead execution
- Building a shared tool library consumed by multiple services in a monorepo
- Testing MCP tools programmatically in integration test suites

### Skip When

- Deploying a standalone MCP server that listens on a port -- use `--target node` or `build-for-cli`
- Building a browser-based MCP client -- use `build-for-browser`
- Deploying to Cloudflare Workers -- use `deploy-to-cloudflare`

> **Decision:** Choose this skill when you need MCP tools as a library or programmatic API; use other targets for standalone servers or browser clients.

## Build Command

```bash
frontmcp build --target sdk
```

Produces dual-format output:

- `{name}.cjs.js` — CommonJS format
- `{name}.esm.mjs` — ES Module format
- `*.d.ts` — TypeScript declarations

All `@frontmcp/*` dependencies are marked as external (not bundled).

## Disable HTTP Server

Set `serve: false` in your `@FrontMcp` decorator to prevent the HTTP listener from starting:

```typescript
@FrontMcp({
  info: { name: 'my-sdk', version: '1.0.0' },
  apps: [MyApp],
  serve: false, // No HTTP server — library mode only
})
class MySDK {}
```

## Programmatic Usage with `create()`

The `create()` factory spins up a server from a flat config object — no decorators or classes needed. It runs no MCP client, so it needs no `@modelcontextprotocol/client`; `connect*()` below does.

```typescript
import { create, z } from '@frontmcp/sdk';

const server = await create({
  info: { name: 'my-service', version: '1.0.0' },
  tools: [
    tool({
      name: 'calculate',
      description: 'Perform calculation',
      inputSchema: {
        a: z.number(),
        b: z.number(),
        operation: z.enum(['add', 'subtract', 'multiply', 'divide']),
      },
      outputSchema: { result: z.number() },
    })((input) => {
      switch (input.operation) {
        case 'add':
          return { result: input.a + input.b };
        case 'subtract':
          return { result: input.a - input.b };
        case 'multiply':
          return { result: input.a * input.b };
        case 'divide':
          // `z.number()` accepts 0, so guard the divisor: 1/0 is Infinity, which JSON
          // serialises as null, and 0/0 is NaN, which the output schema rejects with an
          // opaque error. Fail with a message the caller can act on instead.
          if (input.b === 0) throw new Error('Cannot divide by zero');
          return { result: input.a / input.b };
      }
    }),
  ],
  cacheKey: 'my-service', // Reuse same instance on repeated calls
});

// Call tools directly. A tool error is an isError result with _meta.code, as an MCP client gets it;
// an unknown tool rejects with McpError -32602 (data.code TOOL_NOT_FOUND)
const result = await server.callTool('calculate', { a: 2, b: 2, operation: 'add' });
// Without authContext.user the call runs as an anonymous caller (anon:<id>, one per session), as an HTTP
// request without a token. Name the caller of one call: user claims, token, sessionId, extra, and its OAuth scopes.
// Without a sessionId, the calls of one caller (issuer, tenant and subject) share a session of their own. Give a
// sessionId to one caller only: what is kept for a session, approvals and credentials included, belongs to whoever uses it
await server.callTool('calculate', { a: 1, b: 1, operation: 'add' }, { authContext: { scopes: ['math:use'] } });
// Made inside a tool, it is still a client's request with the caller it names: the tool's caller, surface, skill session
// and agent call depth don't apply. It is answered like any client's: output.budget and result handles shorten it,
// /metrics counts it, and a tool that clients cannot call is not found. For a call by the tool itself, with the whole
// answer, use this.callTool()
// Request metadata reaches this.context.metadata: userAgent, clientIp (an IP address) and
// x-frontmcp-* customHeaders (other keys are dropped); x-frontmcp-trace-id continues a trace
await server.callTool(
  'calculate',
  { a: 1, b: 1, operation: 'add' },
  { metadata: { customHeaders: { 'x-frontmcp-disable-cache': 'true' } } },
);
// Platform bindings (a Worker / Durable Object / queue consumer `env`) reach this.workerEnv in the
// tool, resource, prompt, job or agent the call runs; they replace create({ workerEnv })'s default
await server.callTool('calculate', { a: 1, b: 1, operation: 'add' }, { workerEnv: env });

// List available tools: every page is read, so this is the whole list (no `nextCursor`).
// To page yourself: `listTools({ paginate: true })`, then `listTools({ cursor: page.nextCursor })`.
const { tools } = await server.listTools();

// Clean up
await server.dispose();
```

> **Never `eval()` tool input.** A tool's arguments come from the MCP caller, or from an LLM acting
> on caller-controlled prompts — they are untrusted by definition. `eval` on that value runs with the
> embedding process's full authority: environment credentials, the filesystem, the network, and
> `process.getBuiltinModule('child_process')`. Output-schema validation cannot help, because the side
> effects happen before the result is validated. Model the operation in the schema, as above, so the
> set of things the tool can do is fixed at design time.

### CreateConfig Fields

```typescript
create({
  // Required
  info: { name: string; version: string },

  // App-level (merged into one synthetic app, which joins the server's root scope)
  tools?: ToolType[],
  resources?: ResourceType[],
  prompts?: PromptType[],
  agents?: AgentType[],
  skills?: SkillType[],
  plugins?: PluginType[],
  providers?: ProviderType[],
  adapters?: AdapterType[],

  // Server-level: every other @FrontMcp option, passed on as it is (except splitByApp, and http beyond forwardHeaders)
  auth?: AuthOptionsInput, // the server's auth, as @FrontMcp({ auth })
  http?: { forwardHeaders?: string[] }, // request headers a call's metadata.customHeaders keeps, as @FrontMcp({ http })
  redis?: RedisOptionsInput,
  transport?: TransportOptionsInput,
  logging?: LoggingOptionsInput, // without it: `warn`, or the level FRONTMCP_LOG_LEVEL names
  elicitation?: ElicitationOptionsInput,
  output?: OutputPolicy,  // as @FrontMcp({ output })
  throttle?: GuardConfig, // as @FrontMcp({ throttle })
  fetch?, ui?, authorities?, instructions?, channels?, tasks?, health?, metrics?, observability?, // ...

  // create()-specific
  appName?: string,       // defaults to info.name
  cacheKey?: string,      // same key = reuse server instance (it keeps the first call's workerEnv)
  machineId?: string,     // stable session ID across restarts
  workerEnv?: Readonly<Record<string, unknown>>, // default bindings for this.workerEnv (per call: callTool(..., { workerEnv }))
})
```

A `create()` server builds one scope, the root scope, which holds the synthetic app (`standalone: false`) and applies `auth` as the server's auth. A server-scoped plugin (`@Plugin({ scope: 'server' })`) in `plugins` installs there. Up to 1.9.4 the synthetic app had a scope of its own and an empty root scope started too, so every `create()` server ran two task stores, two task runners and their timers, and a server-scoped plugin failed with `InvalidPluginScopeError`.

A server that `create()`, `createDirect()` or `connect()` builds serves whoever calls it, so it is built outside every request, also when a tool of another server calls them: its providers' constructors, `onReady()` and the timers they start see no caller, and neither does their `onShutdown()`, whoever ends the server. The platform bindings of the call that builds or ends it stay readable in the request context (`platformEnv` of the `FrontMcpContextStorage` store, and `this.workerEnv` in a channel's `onConnect()`), so give every call the same bindings where shared work reads them. In a browser build without `AsyncContext` no caller is seen only until the first `await` of the build or the shutdown, and no bindings are kept (see `build-for-browser`). A server that a tool starts with `bootstrap()` or `runUnixSocket()` listens, and answers its requests, outside that tool's request too. The tool goes on in its own request.

A `create()`, `createDirect()` or `connect()` server is reached in process only, so its scopes set up nothing that serves HTTP: no transport (`scope.transportService` is `undefined`), no `http:*` flows, custom `http.routes`, channel webhook routes or health checks (`scope.healthService` is `undefined`). Of `http`, only `forwardHeaders` applies: a `create()` or `createDirect()` call's `DirectCallOptions.metadata.customHeaders` keeps the headers it names, as an HTTP request does. A `connect()` client's `callTool()` takes no per-call metadata. Without `auth`, the scope's auth is public mode without the OAuth, discovery and session flows (`scope.auth.options.mode` is `'public'`); with `auth`, it is the auth of that mode with its flows, as before. To serve the same config over HTTP, use `FrontMcpInstance.bootstrap()`, `createHandler()` or `createFetchHandler()`.

## Platform-Specific Connections

Use `connect*()` functions to get tools formatted for a specific LLM platform:

> **Install the MCP client to connect.** `connect()`, `connectOpenAI()`, `connectClaude()`, `connectLangChain()`,
> `connectVercelAI()` and `server.connect()` on a `create()` server run an MCP client, from
> `@modelcontextprotocol/client`, an optional peer that `@frontmcp/sdk` does not install. Add it to your
> `dependencies`: `npm i @modelcontextprotocol/client`. Without it, the first `connect*()` fails with an error that names
> the package to install. A library that only calls tools through `create()` (`callTool()`, `listTools()` and the rest)
> needs nothing: it builds, runs and type-checks without the client.

### OpenAI Function Calling

```typescript
import { connectOpenAI } from '@frontmcp/sdk';

const client = await connectOpenAI(MyServerConfig, {
  session: { id: 'user-123', user: { sub: 'user-id' } },
});

const tools = await client.listTools();
// Returns OpenAI format: [{ type: 'function', function: { name, description, parameters, strict } }]
// strict is true when every argument is required, as OpenAI's strict mode needs; false with an optional argument

// A string: the tool's text as it sent it (a JSON text stays a string), what an OpenAI tool message takes.
// A namespaced tool (status-tools.get_status) is listed as status-tools_get_status, and callTool() takes that name.
const result = await client.callTool('my-tool', { arg: 'value' });
await client.close();
```

### Anthropic Claude

```typescript
import { connectClaude } from '@frontmcp/sdk';

const client = await connectClaude(MyServerConfig);
const tools = await client.listTools();
// Returns Claude format: [{ name, description, input_schema }]
```

### LangChain

```typescript
import { connectLangChain } from '@frontmcp/sdk';

const client = await connectLangChain(MyServerConfig);
const tools = await client.listTools();
// Returns LangChain tool schema format
const result = await client.callTool('my-tool', { arg: 'value' });
// A string: the tool's text, as for OpenAI
```

### Vercel AI SDK

```typescript
import { connectVercelAI } from '@frontmcp/sdk';

const client = await connectVercelAI(MyServerConfig);
const tools = await client.listTools();
// Returns Vercel AI SDK format
const result = await client.callTool('my-tool', { arg: 'value' });
// One JSON value: the result's structuredContent, else its text parsed when it is JSON, else the text
```

### ConnectOptions

```typescript
const client = await connectOpenAI(config, {
  clientInfo: { name: 'my-app', version: '1.0' },
  session: { id: 'session-123', user: { sub: 'user-id', name: 'Alice' }, scopes: ['tickets:write'] },
  authToken: 'jwt-token-here',
  capabilities: { roots: { listChanged: true } },
  workerEnv: env, // platform bindings this client's calls read as this.workerEnv (never copied into process.env)
});

// One app of a splitByApp server (or a standalone app's own endpoint): its tools only
const billing = await connect(config, { app: 'billing' });
const billingServer = await FrontMcpInstance.createDirect(config, { app: 'billing' });
```

`session.user` is a user of the server's own sign-in, or of the app's when the server's apps sign users in in several ways: the same `sub` at two such apps is two users (since 2.0, BC2-243).

`authToken` is verified as the HTTP transport verifies an `Authorization: Bearer` token, per the server's `auth` mode (the `session:verify` flow, as for a request to `http://localhost<entryPath>`). Its verified claims are the caller: `this.auth`, `authInfo.user`, and the roles and permissions `authorities` rules read through `claimsMapping`, in place of `session.user`. A token the server rejects makes `connect()` reject with `UnauthorizedError` (403 `INSUFFICIENT_SCOPE` for missing `requiredScopes`). A public server verifies no opaque token, and a `connect()`, `create()` or `createDirect()` server without `auth` verifies no token at all (its scope has no `session:verify` flow, see above): the token names no caller, so the caller is anonymous unless `session.user` names one, and the tools just receive the token as `authInfo.token`. Up to 1.11.0 the token only reached `authInfo.token`, and authorization saw an anonymous caller.

`server.dispose()` shuts the whole server down (every scope, the endpoints it doesn't serve included), as `FrontMcpInstance.shutdown()` does. It runs every provider's `onShutdown()` (`create()` and `createDirect()` run their `onReady()` before returning), stops every timer the server started (provider session cleanup, the in-memory auth stores, the task store's and the auth layer's storage sweepers), closes the storage the auth layer opened, and leaves no reference to the server on a `Plugin.init()` record, so a process can create and dispose servers repeatedly without keeping the disposed ones in memory (up to 1.9.4 four 60-second intervals and the first server's plugin records kept every disposed server reachable). An `app` without an endpoint of its own rejects after the server built for it is shut down; `connect()` then also disposes the shared server when no other client uses it, so the next `connect()` builds a new one.

### Who the Caller Is

A host names the caller in the `authContext` of a direct call or of the WebMCP plugin, in the `session` of `connect()`, or with `authInfo` and `setAuthInfo()` of `createInMemoryServer()`. Sessions and everything kept for a user (approvals, memory, credentials, secrets, job runs, tasks, cached answers) know the caller by one rule:

- **Subject:** the first of `extra.userId`, `extra.sub` and `user.sub` (of `extra.user` without a `user`). A `clientId` counts only without one of them, and has no credentials, since the users of an application may share it.
- **Numbers:** an ID or a tenant may be a number, which is its text: `7` and `'7'` are the same user. An empty string and `NaN` are no ID, so the next one counts.
- **Issuer and tenant:** `user.iss` and `extra.tenant` belong to the name. The same subject at two issuers, or in two tenants, is two users. A user the host names without an `iss`, or with the one of the server or its provider, is the server's own; the user of a token without an `iss`, over HTTP, is not. `extra.signInIssuer` is the issuer of an `extra.userId` or `extra.sub`, and of a `user` without an `iss`. Given for an `extra.userId` or `extra.sub`, it belongs to the name even when it is the server's own issuer: give it in every place that names this user, or in none. Feature flags are evaluated for the subject alone.
- **Without an ID:** the caller is known by the `token` and the tenant, so a new token is a new caller.

`setAuthInfo()` applies to the calls that start after it. A call that was sent before it and not awaited may start after it too, and then runs as the new caller: await the calls of one caller before you name the next one. The resource subscriptions of the caller before end: a client that serves several callers subscribes again after each change, also for a caller it had before. The channels the client follows stay as it chose them, also when it chose none. The first caller you name keeps the session of the connection; with another one the server asks the client for its roots again (`roots/list`), and has no roots for it when it does not answer.

## DirectClient API

All `connect*()` functions return a `DirectClient` with these methods:

| Method                                        | Description                                                                                                                                                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listTools()`                                 | List tools in platform-specific format                                                                                                                                                                                                                   |
| `callTool(name, args, options?)`              | Execute a tool; with an LLM platform format (OpenAI, Claude, LangChain, Vercel AI) a failed call (`isError`) rejects with `ToolCallError` (`message`, raw `result`). `{ onProgress }` sends a progress token, so the tool's `this.progress()` reaches it |
| `listResources()`                             | List all resources (follows every page)                                                                                                                                                                                                                  |
| `readResource(uri)`                           | Read a resource                                                                                                                                                                                                                                          |
| `listPrompts()`                               | List all prompts (follows every page)                                                                                                                                                                                                                    |
| `getPrompt(name, args)`                       | Get a prompt                                                                                                                                                                                                                                             |
| `onElicitation(handler)`                      | Answer the tools' `this.elicit()` questions (the handler gets `elicitId`, `expiresAt`, `message`, `requestedSchema`, `mode`). Pass `onElicitation` to `connect()` to declare elicitation; without it the tool gets the fallback flow                     |
| `submitElicitationResult(elicitId, response)` | Answer a fallback question (`_meta.elicitationPending.elicitId`): calls the `sendElicitationResult` tool and returns the waiting tool's result                                                                                                           |
| `setLogLevel(level)`                          | Set the `notifications/message` level                                                                                                                                                                                                                    |
| `close()`                                     | Clean up connection; clients of the same config share one server, disposed when the last of them closes. A `server.connect()` client leaves its server to `server.dispose()`                                                                             |

A call that a tool makes through a client is answered like any other call of a client: `output.budget`, result handles and the `clients` profile of its `clientInfo.name` shape the answer, so it can be shortened or come without `structuredContent`. `this.callTool()` gets the whole answer.

A callback that a tool gives its client (`onProgress`, `onElicitation()`, `onNotification()`, `onResourceUpdated()`) runs in that tool's request, so `this.callTool()` in it calls for the tool's own caller. In a browser build without `AsyncContext` a tool cannot wait for its client at all (see `build-for-browser`).

## SDK vs Node Target

| Aspect       | `--target sdk`                    | `--target node`       |
| ------------ | --------------------------------- | --------------------- |
| Output       | CJS + ESM + .d.ts                 | Single JS executable  |
| HTTP server  | No (`serve: false`)               | Yes (listens on port) |
| Use case     | Library/embed in apps             | Standalone deployment |
| Distribution | npm package                       | Docker/binary         |
| Tool format  | Platform-specific via connect\*() | Raw MCP protocol      |

## Verification

```bash
# Build
frontmcp build --target sdk

# Check outputs
ls dist/
# my-sdk.cjs.js  my-sdk.esm.mjs  *.d.ts

# Test programmatically
node -e "const { create } = require('./dist/my-sdk.cjs.js'); ..."
```

## Common Patterns

| Pattern             | Correct                                     | Incorrect                                | Why                                                         |
| ------------------- | ------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------- |
| HTTP server         | `serve: false` in `@FrontMcp` decorator     | Omitting `serve` (defaults to `true`)    | SDK mode should not bind a port                             |
| Dependency bundling | `@frontmcp/*` marked as external            | Bundling all `@frontmcp/*` packages      | Consumers already have these as peer deps                   |
| Instance reuse      | Pass `cacheKey` to `create()`               | Call `create()` on every request         | Same key reuses the server instance, avoiding repeated init |
| Cleanup             | Call `server.dispose()` or `client.close()` | Letting the process exit without cleanup | Avoids leaked connections and open handles                  |
| Platform tools      | `connectOpenAI()` for OpenAI format         | Manually formatting tool schemas         | `connect*()` handles schema translation automatically       |

## Verification Checklist

**Build**

- [ ] `frontmcp build --target sdk` completes without errors
- [ ] Output contains `.cjs.js`, `.esm.mjs`, and `.d.ts` files
- [ ] `@frontmcp/*` packages are not included in the bundle

**Programmatic API**

- [ ] `create()` returns a working server instance
- [ ] `server.callTool()` executes tools and returns results
- [ ] `server.listTools()` returns all registered tools
- [ ] `server.dispose()` cleans up without errors

**Platform Connections**

- [ ] `connectOpenAI()` returns tools in OpenAI function-calling format
- [ ] `connectClaude()` returns tools in Anthropic `input_schema` format
- [ ] `client.close()` releases all resources

## Troubleshooting

| Problem                         | Cause                                              | Solution                                                            |
| ------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| HTTP server starts unexpectedly | Missing `serve: false` in decorator                | Add `serve: false` to the `@FrontMcp` options                       |
| `create()` returns stale tools  | Cached instance from a previous `cacheKey`         | Use a unique `cacheKey` or call `dispose()` before re-creating      |
| TypeScript types missing        | `.d.ts` files not generated                        | Ensure `tsconfig` has `declaration: true` and build target is `sdk` |
| `connectOpenAI()` format wrong  | Using raw `listTools()` instead of platform client | Use `connectOpenAI()` which formats tools for OpenAI automatically  |
| Bundle includes `@frontmcp/*`   | Build config missing externals                     | Verify `--target sdk` is set; it marks `@frontmcp/*` as external    |

## Examples

| Example                                                                         | Level        | Description                                                                                                |
| ------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| [`connect-openai`](../examples/build-for-sdk/connect-openai.md)                 | Intermediate | Use `connectOpenAI()` to get tools formatted for OpenAI's function-calling API.                            |
| [`create-flat-config`](../examples/build-for-sdk/create-flat-config.md)         | Basic        | Spin up an in-memory FrontMCP server from a flat config object using `create()`.                           |
| [`multi-platform-connect`](../examples/build-for-sdk/multi-platform-connect.md) | Advanced     | Connect the same FrontMCP server to multiple LLM platforms using platform-specific `connect*()` functions. |

> See all examples in [`examples/build-for-sdk/`](../examples/build-for-sdk/)

## Reference

- **Docs:** <https://frontmcp.dev/reference/sdk/connect>
- **Related skills:** `build-for-cli`, `build-for-browser`, `deploy-to-cloudflare`
