---
name: build-for-browser
description: Build a FrontMCP server or client for browser environments and frontend frameworks
---

# Building for Browser

Build your FrontMCP server or client for browser environments.

## When to Use This Skill

### Must Use

- Building a browser-compatible MCP client or tool interface for a web application
- Embedding MCP tools in a React, Vue, or other frontend framework using `@frontmcp/react`
- Creating a client-side bundle that connects to a remote MCP server

### Recommended

- Prototyping MCP tool UIs in the browser before building a full backend
- Shipping a web-based admin dashboard that lists and invokes MCP tools
- Building a PWA or single-page app that consumes MCP resources

### Skip When

- Running MCP tools on a Node.js server -- use `--target node` or `build-for-cli`
- Embedding MCP in an existing Node.js app without HTTP -- use `build-for-sdk`
- Deploying to Cloudflare Workers or other edge runtimes -- use `deploy-to-cloudflare`

> **Decision:** Choose this skill when the MCP consumer runs in a browser; use server-side build targets for Node.js environments.

## Build Command

```bash
frontmcp build --target browser
```

### Options

```bash
frontmcp build --target browser -o ./dist/browser   # Custom output directory
frontmcp build --target browser -e ./src/client.ts   # Custom entry file
```

## Browser Limitations

Not all FrontMCP features are available in browser environments:

| Feature                     | Browser Support | Notes                                                                                                                                                                                     |
| --------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tools (client-side)         | Yes             | Can define and run tools                                                                                                                                                                  |
| Resources                   | Yes             | Read-only access                                                                                                                                                                          |
| Prompts                     | Yes             | Full support                                                                                                                                                                              |
| JSON Schema, TypeBox        | Yes             | Checked with `@cfworker/json-schema`, which takes a few values that Ajv on Node.js refuses: see "JSON Schemas" in [`deploy-to-cloudflare`](./deploy-to-cloudflare.md#workers-limitations) |
| Redis                       | No              | Use in-memory or connect to server                                                                                                                                                        |
| SQLite                      | No              | No filesystem access                                                                                                                                                                      |
| File system utilities       | No              | `@frontmcp/utils` fs ops throw in browser                                                                                                                                                 |
| Crypto (`@frontmcp/utils`)  | Yes             | Uses WebCrypto API; `sha1()` is Node-only and throws in a browser                                                                                                                         |
| Direct client (`connect()`) | Yes             | In-memory connection                                                                                                                                                                      |
| `ConfigPlugin`              | Yes             | No `.env` / `config.yml` files: schema defaults and `process.env` only                                                                                                                    |
| Shared server, Unix socket  | No              | `runShared()` and `runUnixSocket()` reject in a page                                                                                                                                      |
| Skilled OpenAPI plugin      | Yes             | See [Skilled OpenAPI in a Page](#skilled-openapi-in-a-page)                                                                                                                               |

A store never picks Redis or SQLite on its own in a page. When the config would give one to a store, `create()` fails at startup, before any store opens, with one `BrowserStoreUnavailableError` (`BROWSER_STORE_UNAVAILABLE`) that names every such store and its switch:

| Store                                                   | Refused when                                                                                                               | Switch                                               |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Background tasks                                        | `tasks.redis`, `tasks.sqlite`, or the top-level `redis`/`sqlite` they take                                                 | `tasks.store: false`                                 |
| Elicitation                                             | `elicitation.redis`, or the top-level `redis`/`sqlite`                                                                     | `elicitation.store: false`                           |
| Persistent questions                                    | their storage, the `redis`/`sqlite` they take, or their default SQLite file                                                | `elicitation.persistent.storage: { type: 'memory' }` |
| Jobs                                                    | `jobs.store.redis`/`sqlite`, or the top-level `redis`/`sqlite`                                                             | `jobs.store: false`                                  |
| Rate limits                                             | `throttle.storage: { type: 'redis' }` or `{ type: 'sqlite' }` with `fallback: 'error'`, the production default (see below) | `throttle.storage: { type: 'memory' }`               |
| Auth tokens                                             | `auth.tokenStorage: { redis }` or `{ sqlite }`                                                                             | `auth.tokenStorage: 'memory'`                        |
| Secure store (`this.secureStore`)                       | `auth.secureStore: { redis }` or `{ sqlite }`                                                                              | `auth.secureStore: 'memory'`                         |
| Skills HTTP cache                                       | `skillsConfig.cache.redis` with `provider: 'redis'`                                                                        | leave `skillsConfig.cache.redis` out                 |
| A plugin's store (`CachePlugin`, `ApprovalPlugin`, ...) | the plugin's Redis or SQLite option                                                                                        | the plugin's memory option                           |

Rate limits are refused only where the guard itself would fail to start: with `throttle.enabled`, or with it `false` and an `auth.publicAccess` whose `rateLimit` isn't `0`, and only on a store the page can't open with `fallback: 'error'`. With `fallback: 'memory'` (set, or the default outside production) the page starts the guard on per-instance counters and logs one warning, `A browser cannot open Redis or SQLite: rate limits use per-instance counters in place of throttle.storage: { type: 'redis' } (throttle.storage.fallback: 'memory')`, as the guard does on Node when its store can't be reached. A Redis client you built and pass as `throttle.storage: { type: 'redis', redis: { client } }` is used as it is, whatever the `fallback`: FrontMCP opens no connection for it. (1.11.0-rc.1 refused both.)

With the switches set, the top-level `redis` and `sqlite` may stay in the config: those stores keep their state in memory (on Node too), and the page opens neither. Upstash and Cloudflare KV, reached over HTTPS, are allowed. Up to 1.10 a task, elicitation or job store on Redis fell back to memory with a console warning (the Redis client cannot load in a page), a store on SQLite, or persistent questions, failed startup with a module or store error, the rate-limit, auth-token, secure and skills-cache stores failed with the storage layer's errors (or fell back to memory), and startup refused the SDK's stores first: a plugin's store was named only once those were switched off.

Two stores are refused where they open, with the same error: a resource store (`resourceStore({ storage: { type: 'redis' } })` or `'sqlite'`) when it connects, which for one a resource serves (`@Resource({ from })`) is at startup, naming `storage: { type: 'memory' }`; and `sqliteStorageProvider()` when its provider is built at boot (inside the provider's `ProviderConstructionError`, as `originalError`).

The official plugins name theirs and their memory option: `CachePlugin` and `RememberPlugin` on `type: 'redis'` or `'redis-client'`, or on `'global-store'` with a Redis `redis`, name `type: 'memory'`; `ApprovalPlugin` and `ResultHandlesPlugin` on `storage: { type: 'redis' }` or `{ type: 'sqlite' }` name `storage: { type: 'memory' }`. `init()` no longer throws for them in a page, and on Node a `type: 'redis'` cache or remember store connects when the first server that installs it starts rather than when `init()` runs, and the servers that share one `init()` share its client. Up to 1.10 the cache and remember plugins opened the Redis client anyway and failed on first use, and the approval and result-handles plugins fell back to memory with a warning or, in production, failed with a connection or module error. A plugin of your own declares its stores with `static browserStores` (see [`create-plugin`](../../frontmcp-development/references/create-plugin.md#a-store-a-browser-cannot-open)).

`CachePlugin` and `RememberPlugin` load `ioredis` when they build a Redis store, so a page that uses them on memory or Upstash does not bundle it (up to 1.10 it did, in the page's first chunk).

> **A REST token in a page is public.** Upstash (`UPSTASH_REDIS_REST_TOKEN`, or `redis: { provider: 'upstash', token }`) is reached over HTTPS, so a page can use it, but the token goes into the bundle, where every visitor can read it and use it on the whole database. Use it from a page only with a token scoped to what every visitor may do (Upstash's read-only token, for example), or keep the store behind your own server.

In a page the server logs at `warn` unless `logging.level` is set, and it never prints the "No distributed storage backend detected in production" warning (a browser bundle has `NODE_ENV=production`, but there is no Redis to configure), nor the "requestState is signed with a per-process key" warning (a page is one instance). Up to 1.9.4 it logged about 20 INFO lines while starting, an INFO block on every tool call, and that warning once per scope.

### NODE_ENV in the browser

`runtimeContext.env`, `isProduction()` / `isDevelopment()` and error formatting all read one value:
a `process` shim's `NODE_ENV` (`globalThis.process.env.NODE_ENV`) first, then the value the bundler
inlines for `process.env.NODE_ENV`. With neither, `env` is `development` while `isDevelopment()` stays
`false`, as on Node, and errors keep
their message. Set `NODE_ENV=production` for production errors (an error ID, no stack) and to hide
`/readyz` probe details. Up to 1.9.1 the browser build reported `env: 'production'` while formatting
errors for development.

`getEnv()` and `getEnvFlag()` from `@frontmcp/utils` find no other variable in a page, also with such a shim. Vercel's
edge runtime resolves the same browser build, but defines `EdgeRuntime`: there they read `process.env`, as on Node.

### Keys kept in browser storage

`createKeyPersistence()` from `@frontmcp/utils` keeps its key records in IndexedDB in a browser (`type: 'auto'` or
`'indexeddb'`), or in localStorage (`'localstorage'`, and `'auto'` without IndexedDB), and encrypts each record at rest
with AES-256-GCM: with `encryptionKey` (32 bytes kept outside browser storage) when you pass one, else with a
non-extractable WebCrypto key it creates once and keeps in IndexedDB. The IndexedDB records sit under
`frontmcp:keys-v2:<kid>` in the `frontmcp` database; the clear-text records 1.x wrote under `frontmcp:keys:` are
encrypted when it opens, then deleted. WebCrypto is missing on a page served over plain `http://` (other than
localhost): pass `encryptionKey` there, or `'indexeddb'` throws `IndexedDBKeyRequiredError`.

When a 1.x record can't be moved, `createKeyPersistence()` throws `IndexedDBKeyMigrationError` (also with `'auto'`,
which then does not fall back to another store) and keeps the clear-text records it did not move, so no key is lost;
the error's `cause` holds the failure. The usual cause is an encrypted copy the key in use can't read: the page passes
another `encryptionKey` than the one that wrote it, or the kept WebCrypto key was deleted. Pass the `encryptionKey` the
records were written with.

```typescript
import { createKeyPersistence, IndexedDBKeyMigrationError } from '@frontmcp/utils';

try {
  const keys = await createKeyPersistence();
  const session = await keys.getOrCreateSecret('session');
} catch (error) {
  if (error instanceof IndexedDBKeyMigrationError) {
    // a 1.x key record could not be encrypted: open with the encryptionKey it was written with
  }
  throw error;
}
```

A `KeyPersistence` that you build on a storage of your own (`new KeyPersistence({ storage })` or
`createKeyPersistenceWithStorage(storage)`) uses that storage as it is. A storage that writes values as clear text
into browser storage the page's scripts can read declares `readonly writesPlaintext = true`, as a `LocalStorageAdapter`
or `IndexedDBStorageAdapter` without an `encryptionKey` does; `KeyPersistence` then logs one warning. Set
`requireEncryptedStorage: true` to refuse such a storage instead: the constructor throws `PlaintextKeyStorageError`.

```typescript
import { KeyPersistence, PlaintextKeyStorageError } from '@frontmcp/utils';

try {
  const keys = new KeyPersistence({ storage: myStorage, requireEncryptedStorage: true });
} catch (error) {
  if (error instanceof PlaintextKeyStorageError) {
    // the storage writes clear text: give it an encryption key, or use createKeyPersistence()
  }
}
```

### Request context in the browser

A browser has no `AsyncLocalStorage`. Unless the runtime provides TC39 `AsyncContext`
(`getAsyncContextMode()` from `@frontmcp/utils` is then `'native'`), the browser build runs
requests one at a time (`'serialized'`) so a request never reads another request's session, auth
info or running tool:

- `DirectMcpServer` calls, `connect()` clients and `createFetchHandler` requests take turns. A
  request keeps its turn until it returns and everything it started has unwound; background jobs,
  workflows and tasks take their own turn afterwards.
- A request waiting on its client (elicitation, `roots/list`) steps aside while it waits.
- Concurrent tool calls inside one request (`Promise.all`) are refused with
  `AsyncContextOverlapError` once they overlap. Run them one after another.
- Calls to two remote MCP apps that overlap inside one request send each remote only the headers of its
  own call (`remoteAuth` `forward` or `mapped` credentials), polling included; up to 1.12.2 a call's
  requests could carry the headers of a later call to another remote.
- A workflow runs its ready steps one at a time, whatever its `maxConcurrency`, so each step runs
  once instead of overlapping and being retried.
- A tool must not call a server of the page through a `DirectClient`/`DirectMcpServer` or a fetch handler (it waits for
  its own turn); use `this.scope` flows. A request that waits more than 10s for its turn logs why.
- `server.events.publish()`, and so `usePublishEvent()`, `useDomEventSource()` and `useRouterBridge()`, take a turn like
  a call: a publish made while a request runs comes after that request. Page code, a timer and a listener publish that
  way.
- Code that runs inside a request (a class tool, a hook, an event's `authorize()`, `match()`, `transform()` or
  `onUnsubscribe()`) publishes with `this.events.publish()` or an injected `EventPublisher`, which take no turn. Never
  await `server.events.publish()` there: it waits for the turn of the very request that awaits it, so neither is ever
  answered, and **every later request of the page waits behind them** until the page is loaded again.
- Timers and un-awaited promises must not read request context. After its request, `this.callTool()` works in them: it
  takes a turn, in the request of the tool that made them.
- While another request of the same caller runs, such a late `this.callTool()` runs in that request, which may await it:
  an event bus whose `emit()` awaits its listeners works. A request that sets the call off and does not await it can
  overlap with it, as with any two calls of one request (`AsyncContextOverlapError`). The call has the context of that
  request only until the request ends, and what reads it later fails with `RequestContextNotAvailableError`. So let the
  request await the call, or set the call off while no request of that caller runs.
- That holds between the entry points of a page too (a `connect()` client, `server.callTool()`, the WebMCP plugin) when
  none of them names a user, or all name the same `sub`; the call then runs in the request of the tool that made it, in
  the turn of the one that runs. An `iss` that only some of them name makes no difference, two different ones do. Until
  such a call has ended, `FrontMcpContextStorage` gives the running request that of the call, so let the request await
  it; `this.context` stays the request's own.
- A request must not await `this.callTool()` of an object that a request of another caller made (a listener left before
  the user of the page signed in, say, or by an entry point that names no user when another one names one): the call
  waits for a turn, so the request waits for itself.
- An open `events/stream` (a push subscription of a `connect()` client) gives up its turn while it waits for
  events, so the page's other requests run while it is open.
- Each view of a live route (`@HttpRoute({ sse })`) and each `check()` of an open event stream takes a turn like a
  request, and `match()` and `transform()` run for one open stream after another in the turn of whoever publishes. The
  page's other requests wait meanwhile, so keep them short.
- The webhook subscriptions of a published event are served one after another too, and so are their first deliveries:
  `publish()` returns after the last one, and each slow callback holds up the page's requests for up to
  `webhook.delivery.timeoutMs`.
- The look for ended subscriptions takes a turn of its own, after the request that found it due.
- So does each message a channel's service connection hands to `pushIncoming()`, and the check of an event's payload and
  rules before a `trigger: 'event'` workflow starts.
- An event of a request that a channel handles (an app event a tool emits with `channelEventBus.emit()`, the end of a job
  or of an agent) takes a turn of its own, after that request, with the request's caller, session and trace. The call is
  answered without waiting for the channel, whose `onEvent()` cannot fail it. So never await in a tool what the
  `onEvent()` of an event it raises does: it starts once the tool's request has ended, or while that request waits for an
  answer of its client (`this.elicit()`), which gives up the turn for that time. An app event emitted while no
  request or background job runs takes a turn too. One that page code emits while a request runs counts as an event of
  that request, so let a tool, a job or an idle page emit it.
- `onEvent()` has the turn it runs in until it ends, as a request does. It calls tools with `this.callTool()` and
  publishes with `this.events.publish()`. Never await `server.callTool()` or `server.events.publish()` there: the call
  waits for the turn of the `onEvent()` that awaits it, and every later request of the page waits behind them. Nor may it
  wait for what the `onEvent()` of an app event it emits does, since that one runs after it.
- A tool that `this.callTool()` called and that timed out keeps running in the turn of the request that called it. A tool
  that goes on after such a timeout fails with `AsyncContextOverlapError`, so let the error of the call end it.
- Work that every request shares takes no turn, since the request that starts it may wait for it: a computed resource's
  `produce`, a `global` credential provider's `factory`, the discovery of a remote app, a server built by `create()` or
  `connect()`. It leaves the running request only until its first `await`. It must not call a server of the page, which
  takes a turn, while a request waits for it (a read of the resource, a tool that awaits `create()`): each would wait for
  the other.

## Usage with @frontmcp/react

The browser build is commonly paired with `@frontmcp/react` for React applications. `FrontMcpProvider` takes a pre-created `DirectMcpServer` (via the SDK's `create()` factory) — not a `serverUrl`. Hooks for listing/invoking are `useListTools` / `useCallTool`:

```typescript
import { create } from '@frontmcp/sdk';
import { FrontMcpProvider, useListTools, useCallTool } from '@frontmcp/react';

// Create the server once (outside React) and pass the instance to the provider.
const server = await create({
  info: { name: 'browser-app', version: '1.0.0' },
  // tools/resources/prompts as flat config (see build-for-sdk)
  tools: [/* ... */],
});

function App() {
  return (
    <FrontMcpProvider server={server}>
      <ToolUI />
    </FrontMcpProvider>
  );
}

function ToolUI() {
  // useListTools returns ToolInfo[] directly (live-updates from the provider's registry).
  const tools = useListTools();
  // useCallTool returns [callFn, state, reset]. Pass the tool name to the hook,
  // and call the returned function with just the arguments object.
  const [callGetWeather, weatherState] = useCallTool('get_weather');
  return (
    <ul>
      {tools.map((t) => (
        <li key={t.name}>
          <button onClick={() => callGetWeather({})}>{t.name}</button>
        </li>
      ))}
    </ul>
  );
}
```

Things that trip people up with `@frontmcp/react`:

- A plain Vite app (7 or 8, build and dev server) bundles `@frontmcp/sdk` + `@frontmcp/react` from npm with no Node polyfills, no `process` define and no `express` alias: the bundler resolves the SDK's `browser` export condition to its browser build, for an `import` and for a CommonJS `require()` alike. Don't add `vite-plugin-node-polyfills` for FrontMCP.
- The browser builds of `@frontmcp/sdk`, `@frontmcp/utils` and `@frontmcp/auth` are one ES module per source file, so the bundler keeps only the modules the page reaches, and puts the server `create()` starts, and each feature the config turns on (agents, skills, tool UI, elicitation, jobs, channels, ...), in chunks of their own. Server-only code (the stdio bridge, process supervision, people sign-in, the auth pages, the Redis session stores) stays out of the page. Vite and webpack split them by default; an esbuild build needs `splitting: true` with `format: 'esm'`, or it inlines them all into one file.
- A browser Web Worker gets the same browser builds as a page. webpack's `target: 'webworker'` and Parcel's workers resolve the `worker` and `browser` conditions, Vite resolves `browser` for a worker as for a page, and a worker entry in a webpack page build (`new Worker(new URL('./worker.js', import.meta.url))`) resolves its imports like the page. With Rollup, pass `browser: true` to `@rollup/plugin-node-resolve` (without it Rollup resolves the Node builds); with esbuild, use `platform: 'browser'`. Up to 1.10, `@frontmcp/utils` and `@frontmcp/protocol` gave the `worker` condition their Node builds, so a `target: 'webworker'` bundle failed with `process is not defined` or a missing Node built-in. The Node builds now go to `workerd` (Cloudflare), see `deploy-to-cloudflare`.
- `@frontmcp/sdk`'s `dist/browser/index.cjs` is the browser build a `require()` gets without the `module` condition (jest-environment-jsdom, for example). It requires `@frontmcp/storage-sqlite` on first use instead of bundling it (up to 1.10 it bundled it, with its `node:events` imports). It keeps `require()`s of Node built-ins inside the Node-only features (the ESM loader, worker offload, the jobs' free-memory check, the stdio console, the file logger, the SQLite default paths): each runs only when its feature does, which a page never asks for. A tool that follows `require()` in that file must map Node built-ins to empty modules; bundlers resolve the ES module build instead.
- webpack 5 builds a page (`target: 'web'`) or a Web Worker (`target: 'webworker'`) with no Node fallbacks: the browser builds import no Node built-in, so don't add `resolve.fallback` entries, `node-polyfill-webpack-plugin` or a `node:` scheme rewrite for FrontMCP. A Node-only feature loads its built-ins on first use. The shared local server (`runShared()`) and Unix sockets (`runUnixSocket()`) are left out of the browser builds, and calling them in a page rejects with `BrowserEntryPointUnavailableError` (`BROWSER_ENTRY_POINT_UNAVAILABLE`). A `@FrontMcp` class imported in a page or Web Worker doesn't start an HTTP server, and `bootstrap()` there rejects the same way (since 1.14; up to 1.13 the decorator tried, and logged `[FrontMCP] server failed to start: ProviderConstructionError: ... ExpressHostAdapter is not available in browser environments` while `create()` and `createFetchHandler()` still served). Up to 1.10 the SDK's browser build imported `node:cluster`, `node:net`, `node:path`, `node:http`, `node:stream` and `node:os` from that code, so webpack stopped with `UnhandledSchemeError: Reading from "node:net" is not handled by plugins` unless the app stubbed them; Vite and esbuild let them through, and `runShared()` failed in a page with `process is not defined`.
- With Vite 7 (Rollup), don't `await create()` at the top level of the entry module — call it from a function or `.then()`. Rollup can put modules the SDK imports lazily in a chunk that imports the entry back, and the top-level `await` then waits on itself.
- Hook options may be written inline. `useStoreResource` / `useReduxResource` / `useValtioResource` and `useApiClient` register again only when the store name, the server, the set of selector / action names (not their order), or what an API operation declares changes; functions are read from the latest render.
- `useApiClient` sends the arguments an operation declares `in: 'query'` as the query string and `in: 'header'` as headers. `parseOpenApiSpec` fills `operation.parameters`; a hand-written operation lists them itself (`parameters: [{ name: 'limit', in: 'query' }]`), or its non-path, non-`body` arguments are not sent. Arrays and objects follow the parameter's OpenAPI `style` / `explode` (which `parseOpenApiSpec` keeps): a query array repeats the key and a query object sends each property as its own parameter by default (`spaceDelimited`, `pipeDelimited` and `deepObject` are honored); a header array or object is comma-separated. A `body` is sent as JSON: for an operation that takes a form, `multipart/form-data` or a text, use `OpenapiAdapter` on a server, or a `client` of your own.
- `useApiClient` checks the arguments that fill an operation's path: one that is missing (`_meta.code` `INVALID_INPUT`), or that is an object, is empty, `.` or `..`, starts with `;`, `.;` or `..;`, or contains `/` or `\` (`INVALID_PATH_PARAMETER`) answers an `isError: true` result, and no request is sent. For an API whose ids contain a slash (`group/project`), pass `allowPathSlashes: true`: the `/` is sent as `%2F`, and a `\` is still refused, as is a segment that is empty, `.` or `..`, or starts with `;`, `.;` or `..;`. Earlier releases sent a missing one as the literal `{id}`.
- `ToolForm` shows an optional enum without a default as unset (an empty choice), and leaves it out of the arguments until the user picks a value.

- `useCallTool`'s `data` is the whole MCP `CallToolResult` (`content`, `structuredContent`, `isError`), not the tool's return value. Render `data.structuredContent ?? data.content`, never `String(data)`. A tool-side failure resolves with `data.isError === true`; `error` is only set when the call throws (for example when the client is not connected).
- `z` is re-exported from `@frontmcp/react`, but `zod` (`^4.6.1`) remains a required peer dependency of `@frontmcp/lazy-zod` and must be installed in the consuming project.
- `create({ resources })` takes `@Resource` classes or `resource(...)(handler)` / `resourceTemplate(...)(handler)` values. A plain `{ uri, name, read }` object is rejected with "Expected a class or a resource function".
- The subpath entries (`@frontmcp/react/state`, `/api`, `/ai`, `/router`) share the root entry's provider and server registry, so `useStoreResource`, `useApiClient`, `useAITools` and `useTools` register against the same `FrontMcpProvider`.
- `createRouterEntries()` from `@frontmcp/react/router` returns `{ tools, resources }` that go straight into `create({ tools, resources })`.

For connecting to a remote MCP server (HTTP), create a server-bound `DirectMcpServer` via `connect()` from `@frontmcp/sdk` and pass that instance to the provider.

- `useDynamicTool` registers a **real server tool** (through `server.registerTool()`), so it runs through the server's flows (plugin hooks, authorities, `availableWhen`) and every client sees it. A name a server tool already has is refused and reported through the provider's `onError` (or `console.warn`) — it no longer shadows the server tool; registering it again (a remount) retries it. The provider's tool listing follows the server's `notifications/tools/list_changed`. On a server with several local apps (`FrontMcpInstance.createDirect({ apps: [...] })`) every dynamic tool must say which app it joins: once per server with `<FrontMcpProvider dynamicToolApps={{ default: 'browser' }}>` (keyed by server name; covers `useDynamicTool`, `mcpComponent`, store actions and `useApiClient`), or per tool with `useDynamicTool({ app })`. A `create()` server has one app, so neither is needed. When two mounted components register the same name, the later definition wins until it unmounts, then the earlier component's `execute` takes over again. Outside the provider, `bindDynamicTools(registry, server, { onError, app })` (exported from `@frontmcp/react`) mirrors a `DynamicRegistry` into a server and returns an unbind function.
- Page code can add tools to the running server: `const unregister = await server.registerTool({ name, description, inputSchema, execute })`. The tool joins the server's app, so it is listed and run through the server's flows (plugin hooks, authorities, `availableWhen`). Arguments are not validated against `inputSchema` — validate in `execute`. `execute` runs outside the request's turn, so it may call the server back. A taken name rejects with `ToolNameConflictError`; names are 1–64 characters.
- `registerTool()` checks the definition before adding it: `inputSchema` must be an object schema (`type: 'object'`), and a non-string `title`/`description` or malformed `annotations`/`availableWhen` rejects with `EntryValidationError` instead of breaking `tools/list` for every tool. Registering on a disposed server (or one disposed before the registration completes) rejects with `InternalMcpError`.

### MCP Events in a page

A `create()` server declares events with `eventDefinitions` (the flat config's `events` key is the server's events
options). The page publishes them with `server.events.publish(event, data)`, which takes a turn, and a class tool with
`this.events.publish(event, data)` (see [Request context in the browser](#request-context-in-the-browser)). A tool the
page registers with `registerTool()` or `useDynamicTool` runs without a turn, so it uses `server.events`.
`@frontmcp/react` adds:

```tsx
import { useRef } from 'react';

import {
  create,
  event,
  FrontMcpProvider,
  useDomEventSource,
  useEventSubscription,
  usePublishEvent,
  z,
} from '@frontmcp/react';
import { createRouteChangedEvent, useRouterBridge } from '@frontmcp/react/router';

const noteAdded = event({ name: 'note.added', payloadSchema: { text: z.string() } });
const server = await create({
  info: { name: 'page', version: '1.0.0' },
  eventDefinitions: [noteAdded, createRouteChangedEvent()],
});

function Notes() {
  const publish = usePublishEvent(); // typed: publish(noteAdded, { text })
  const button = useRef<HTMLButtonElement>(null);
  useDomEventSource(button, 'click', () => ({ name: 'note.added', data: { text: 'clicked' } }));
  const { status, mode } = useEventSubscription('note.added', {}, (occurrence) => console.log(occurrence.data));
  useRouterBridge({ routerEvents: true }); // publishes route.changed on each navigation
  return <button ref={button}>Add</button>;
}
```

- `useEventSubscription(name, args, handler | { onEvent, onError, server, delivery, enabled })` subscribes through
  the provider's in-process client once it is connected, by push over the in-memory connection (poll when the event
  offers only that), with no network. It returns `{ status, mode, error }`; `status` is `idle`, `subscribing`,
  `active`, `ended` or `error`. It unsubscribes on unmount, and again when the name or the arguments change. While
  `enabled` is `false` or the server has no connected client it holds no subscription, and `status` is `idle`.
- `usePublishEvent(serverName?)` returns `server.events.publish` of the provider's server. Without a registered server
  it rejects.
- `useDomEventSource(target, type, toEvent, { server, onError })` listens on `target` only (an element, a ref to one,
  or any `EventTarget`) and publishes what `toEvent(domEvent)` returns (`{ name, data, options? }`, or nothing to
  skip). A failed publish goes to `onError`, or to `console.warn`.
- `useRouterBridge({ routerEvents })` publishes `route.changed` (`{ pathname, search, hash, previous }`) on each
  navigation after the first render; `routerEvents: { eventName, server }` changes the name and the server. Declare
  the event with `createRouteChangedEvent(name?)`. It is off by default.
- `createRemoteEventForwarder({ url, getToken, fetch? })` POSTs `{ name, data, ...options }` to another FrontMCP
  server's publish endpoint (`events.publishEndpoint`, bearer mode) with `Authorization: Bearer <getToken()>`, and
  resolves with its `{ eventId, matched }`. Any other status than 2xx throws `RemoteEventForwardError` with `status`
  and `body`. The options are those of `publish()` without `priority`, which the endpoint refuses.
- An `@Event` class in page code extends `EventContext` from `@frontmcp/react`, which also exports the types its
  methods use (`EventSubscriber`, `EventOccurrenceOf`, `EventSubscriptionRef`, `EventUnsubscribeReason`,
  `EventCheckItem`, `EventCheckResult`, `EventCheckLimits`). Up to 1.12.0 they came from `@frontmcp/sdk` only.

## Exposing Tools to Browser Agents (WebMCP)

Install `@frontmcp/plugin-webmcp`, with `@frontmcp/sdk` at the same version (the plugin takes it as a peer), to register the page server's tools with WebMCP (`document.modelContext`), the API Gemini in Chrome and other in-browser agents use:

```typescript
import { WebMcpPlugin } from '@frontmcp/plugin-webmcp';

const server = await create({
  info: { name: 'shop', version: '1.0.0' },
  tools: [SearchProducts, AddToCart],
  plugins: [WebMcpPlugin.init({ prefix: 'shop.' })],
});
```

- Every agent call runs `tools:call-tool` on the `'webmcp'` surface; use `availableWhen: { surface: ['webmcp'] }` for agent-only tools and `['mcp']` to keep a tool away from browser agents.
- Tools added later (`server.registerTool()`, `useDynamicTool`) are registered automatically; `server.dispose()` unregisters everything.
- WebMCP is in origin trial (Chrome/Edge 149–162). Develop with `chrome://flags/#enable-webmcp-testing` and inspect with DevTools → Application → WebMCP. Without `document.modelContext` the plugin does nothing; load a polyfill such as `@mcp-b/global` for other browsers.
- An agent gets each result once: the tool's `structuredContent` alone when its content only repeats it (one text block with the same JSON or primitive), otherwise `{ content }` (plus `structuredContent`, so distinct text and images are kept). `WebMcpPlugin.init({ result: 'both' })` gives `{ content, structuredContent }`, the shape up to 1.9.4.
- Don't start the server on page load just to offer its tools: `create()` with one tool is about 1.5 MB minified (Vite puts about 1.1 MB of it in the page's first chunk and loads about 0.4 MB more when `create()` runs), and evaluating it is one long task (Lighthouse's Total Blocking Time sees it, since Chrome for Testing has WebMCP on). Generate the list at build time with `listWebMcpTools()` and register it with `registerWebMcpTools()` from `@frontmcp/plugin-webmcp/register`, a chunk without the SDK; the server loads on an agent's first call. See `official-plugins` → WebMCP → "Registering tools before the server loads".

## Skilled OpenAPI in a Page

`@frontmcp/plugin-skilled-openapi` runs in a page's `create()` server, so an agent in the page can use a REST API through `search_skill`, `load_skill`, `execute_action` and `run_workflow`. Install `@enclave-vm/browser` and `@enclave-vm/ast` for `run_workflow`; without them it answers `workflow execution unavailable: the @enclave-vm sandbox is not installed. Install @enclave-vm/browser and @enclave-vm/ast to enable run_workflow.`

- `run_workflow` runs its script in `@enclave-vm/browser`'s two nested sandboxed iframes, whose content security policy blocks `eval`, the `Function` constructor and network access. In a browser Web Worker (no DOM) it uses `@enclave-vm/core`'s interpreter, as on Node.js.
- The limits (25 calls, 8 seconds with its calls, 8 MiB of JSON returned), `callTool(actionId, input, { throwOnError: false })` and its `{ ok, status, data, error? }`, the error texts, `isError` and the `confirm` question are the same as on Node.js. In a page a script returns at most 500 values (properties and list items; 10,000 on Node.js) and a loop makes at most 10,000 iterations. So is the refusal, before the script runs, of a script that uses a global other than `callTool`, `Math` and `JSON`: ``AgentScript rejected: `fetch` isn't available in run_workflow. A script reaches the API only through `callTool(actionId, input)`, and can use `Math` and `JSON`.`` The iframe sandbox also validates the script: `callTool`'s action id must be a string literal. Up to 1.11.1 a page refused `fetch` with `AgentScript validation failed: … Unknown identifier "__safe_fetch"`, and let a script use `Array`, `console` and other globals Node.js doesn't have.
- The outbound check keeps `https:` only (unless `allowHttp`), the operation's service host, and the IP-literal checks (private and loopback refused unless `allowPrivateNetworks`, link-local and metadata always). It skips DNS, which a browser can't do: CORS and Private Network Access decide the connection. On Node.js and Workers an unresolvable name is still refused.
- The API must answer the page's CORS requests, including the preflight for an `authorization` header.
- Every visitor can read the page's credentials and bundle, and change what runs: give the page only a credential the visitor may use (their own token, through `passthroughCallerToken` or a resolver), and let the API authorize each request.
- Vite builds the page as it is. esbuild needs `external: ['node:fs', 'node:http', 'node:https', 'node:url', 'path', 'fs/promises', 'url']`, and webpack 5 `new webpack.IgnorePlugin({ resourceRegExp: /^(node:)?(dns|fs|fs\/promises|http|https|path|url)$/, contextRegExp: /mcp-from-openapi/ })`: `mcp-from-openapi`, under the plugin's OpenAPI runtime, imports them inside `try`/`catch` or on paths a page never takes. Up to 1.12.2 it imported neither `fs` nor `url`, and the lists left them out.

Up to 1.11.0 the plugin failed to start in a page (`setImmediate is not defined`), refused every request to a named host, read answers with `Buffer`, and `run_workflow` needed `@enclave-vm/core`; the SDK's browser build imported `@enclave-vm/core`, so webpack failed on its `vm` and `worker_threads` when it was installed. Up to 1.11.2 a Web Worker could apply the first bundle before the server had its skills registry (`scope.skills not available`), and the server never got its skills; the first bundle now waits for the server to be ready, and a later request applies a bundle that failed to apply again.

## CodeCall in a Page

`@frontmcp/plugin-codecall` runs scripts in a page's `create()` server with its default runtime, `vm.runtime: 'node-vm'`, and no option to change:

```typescript
const server = await create({
  info: { name: 'page', version: '1.0.0' },
  tools: [GetUserTool],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
});
```

- A bundler with the `browser` condition (Vite, webpack, esbuild for a page or a browser Web Worker) picks the `browser` variant of the plugin's `#node-vm-enclave` import. It imports `@enclave-vm/core/browser` (Enclave 2.21.3 or later) with a literal specifier, so the bundle carries Enclave's browser entry and neither the Node barrel nor `node:vm`.
- Scripts run in Enclave's interpreter (`InterpreterAdapter` as the `sandboxAdapter`): validation, tool calls, `getTool`, namespaces, the sidecar, the console and review work as on Node. CodeCall applies Enclave's tool-call sequence checks itself (`EXFIL_LIST_SEND`, `RAPID_ENUMERATION` with `vm.rapidEnumerationThreshold`, `CREDENTIAL_EXFIL`, `BULK_OPERATION`, `DELETE_AFTER_ACCESS`), with Enclave's refusal messages; the double VM's operation rate limit needs `node:vm` and doesn't apply in a page.
- A script gives the same answer as on Node (`@enclave-vm/core` 2.21.10 or later, a dependency of the plugin): its result, error names and messages, the order of the calls in a `parallel()`, and the grace period of a call still running at `vm.timeoutMs`. Only `parallel()` runs calls side by side: a call without `await` is waited for where it is made.
- Keep the plugin's `runs`, `keep`, `budgets` and `review` stores on memory: Redis and SQLite are refused at startup in a page.

Up to 1.15 every script in a page failed with `RUNTIME_UNAVAILABLE` (`could not load @enclave-vm/core`).

## What a Browser Bundle Leaves Out

FrontMCP's optional integrations are optional peer dependencies. In a browser bundle that doesn't install them, the code that would load them is still there, and it fails only when the feature is used:

| Package                                                                                                            | Loaded by                                           | In a browser bundle without it                                                 |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------ |
| `openai`, `@anthropic-ai/sdk`                                                                                      | Agents' built-in LLM adapters                       | Vite emits a stub chunk; an agent call with that adapter throws                |
| `@upstash/redis`                                                                                                   | `@frontmcp/utils` storage providers                 | Vite emits a stub chunk; a page uses memory storage anyway                     |
| `ioredis`, `@frontmcp/storage-sqlite`, `@frontmcp/observability`, `@opentelemetry/api`, `@opentelemetry/sdk-trace` | Redis/SQLite stores, metrics, tracing (`require()`) | Not bundled; reached only on server configurations, never by default in a page |

Nothing warns at build time: Vite's stubs for missing optional peers are silent. Install a package only if the page uses that feature.

## Browser vs Node vs SDK Target

| Aspect      | `--target browser` | `--target node`   | `--target sdk`      |
| ----------- | ------------------ | ----------------- | ------------------- |
| Runtime     | Browser            | Node.js server    | Node.js library     |
| Output      | Browser bundle     | Server executable | CJS + ESM + types   |
| HTTP server | No                 | Yes               | No (`serve: false`) |
| Use case    | Frontend apps      | Standalone server | Embed in Node apps  |

## Verification

```bash
# Build
frontmcp build --target browser

# Check output
ls dist/browser/
```

## Common Patterns

| Pattern           | Correct                                           | Incorrect                                   | Why                                                    |
| ----------------- | ------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------ |
| Crypto usage      | `@frontmcp/utils` (uses WebCrypto)                | `node:crypto`                               | `node:crypto` is not available in browsers             |
| Storage           | In-memory stores or remote API                    | SQLite / Redis directly                     | No filesystem or native TCP in browsers                |
| File system ops   | Avoid `@frontmcp/utils` fs functions              | `readFile()`, `writeFile()`                 | fs utilities throw in browser environments             |
| Entry file        | Separate browser entry (`src/client.ts`)          | Reusing server entry point                  | Server entry may import Node-only modules              |
| Provider props    | `<FrontMcpProvider server={await create({...})}>` | `<FrontMcpProvider config={{ serverUrl }}>` | Real prop is `server: DirectMcpServer`; no `serverUrl` |
| Tool listing hook | `useListTools()` -> `{ data: { tools } }`         | `useTools()` -> `{ tools, callTool }`       | `useTools` is not exported; real hooks are split       |

## Verification Checklist

**Build**

- [ ] `frontmcp build --target browser` completes without errors
- [ ] Output directory contains browser-compatible JS bundle
- [ ] No Node.js-only modules are included in the bundle

**Runtime**

- [ ] Bundle loads in the browser without console errors
- [ ] MCP tools are listed and callable from the frontend
- [ ] WebCrypto-based operations (auth, PKCE) work correctly

**Integration**

- [ ] `@frontmcp/react` provider connects to the remote MCP server
- [ ] Tool invocations return expected results in the UI
- [ ] Resources and prompts render correctly in browser components

## Troubleshooting

| Problem                                                                                                                 | Cause                                                       | Solution                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `Module not found: fs`                                                                                                  | Node.js module imported in browser bundle                   | Use a separate browser entry point that avoids Node-only imports                                                  |
| `crypto is not defined`                                                                                                 | Using `node:crypto` instead of WebCrypto                    | Switch to `@frontmcp/utils` crypto functions                                                                      |
| `node:crypto` or `@upstash/redis` unresolved from `@frontmcp/utils`                                                     | `@frontmcp/utils` 1.9.2                                     | Upgrade: its browser build no longer imports `node:crypto`, and Vite stubs its uninstalled optional peers         |
| `process is not defined` in a Web Worker                                                                                | `@frontmcp/utils` up to 1.10 in a Web Worker                | Upgrade; with Rollup, pass `browser: true` to `@rollup/plugin-node-resolve`                                       |
| webpack: `UnhandledSchemeError: Reading from "node:net"`                                                                | `@frontmcp/sdk` up to 1.10                                  | Upgrade, and drop the Node fallbacks the app added for FrontMCP                                                   |
| `BrowserEntryPointUnavailableError`                                                                                     | `bootstrap()`, `runShared()` or `runUnixSocket()` in a page | Call it from a Node entry; a page serves its tools with `create()`                                                |
| webpack: `UnhandledSchemeError: Reading from "node:http"` (or `"node:fs"`, `Can't resolve 'url'`) in `mcp-from-openapi` | The Skilled OpenAPI plugin's OpenAPI runtime                | Add the `IgnorePlugin` in [Skilled OpenAPI in a Page](#skilled-openapi-in-a-page), which lists `fs` and `url` too |
| `setImmediate is not defined` with the Skilled OpenAPI plugin                                                           | `@frontmcp/plugin-skilled-openapi` up to 1.11.0             | Upgrade                                                                                                           |
| CORS errors on tool calls                                                                                               | MCP server missing CORS headers                             | Configure CORS middleware on the MCP server                                                                       |
| Bundle too large                                                                                                        | All server-side code included                               | Use `--target browser` and a dedicated client entry file                                                          |
| Long task / Total Blocking Time on load with WebMCP                                                                     | The server starts on page load to offer tools               | Register a build-time list with `registerWebMcpTools()` and load the server on the first agent call               |
| `__vite-optional-peer-dep` chunk throws                                                                                 | An optional peer is not installed                           | Install it if the page uses that feature (see What a Browser Bundle Leaves Out)                                   |
| `@frontmcp/utils` fs throws                                                                                             | File system ops called in browser                           | Remove fs calls; use API endpoints or in-memory alternatives                                                      |
| `BrowserStoreUnavailableError` at startup                                                                               | A store would open Redis or SQLite                          | Set every switch the message names (`tasks.store: false`, ...), or leave `redis`/`sqlite` out of the config       |
| `AsyncContextOverlapError`                                                                                              | Concurrent tool calls inside one request                    | Await the calls one after another (no `AsyncContext` in browser)                                                  |
| A call never returns                                                                                                    | A tool calls its own server via a client                    | Call other tools through `this.scope` flows                                                                       |
| `create()` never settles (Vite 7)                                                                                       | Top-level `await create()` in the entry module              | Call `create()` from a function or `.then()`                                                                      |

## Examples

| Example                                                                                               | Level        | Description                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`browser-build-with-custom-entry`](../examples/build-for-browser/browser-build-with-custom-entry.md) | Intermediate | Build a browser bundle using a dedicated client entry file that avoids Node.js-only imports. Re-export the real `@frontmcp/react` symbols (`useListTools`, `useListResources`, `useCallTool`) — `useTools`/`useResources` do not exist. |
| [`browser-crypto-and-storage`](../examples/build-for-browser/browser-crypto-and-storage.md)           | Advanced     | Use `@frontmcp/utils` crypto in the browser, and create the FrontMCP server with `create()` from `@frontmcp/sdk` so the React provider can consume it via the `server` prop.                                                            |
| [`react-provider-setup`](../examples/build-for-browser/react-provider-setup.md)                       | Basic        | Connect a React application to a FrontMCP server using `@frontmcp/react`. `FrontMcpProvider` takes a `DirectMcpServer` instance via the `server` prop — there is no `serverUrl` option.                                                 |

> See all examples in [`examples/build-for-browser/`](../examples/build-for-browser/)

## Reference

- **Docs:** <https://frontmcp.dev/reference/deployment/browser>
- **Related skills:** `build-for-sdk`, `build-for-cli`, `deploy-to-cloudflare`
