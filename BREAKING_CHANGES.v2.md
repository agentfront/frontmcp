# Breaking Changes - FrontMCP v2.0.0

> Planned for 2.0 (#1582). Kept in agreement with `breaking-changes.v2.json`.

FrontMCP 1.15 changes none of this by default. Each entry says what 1.x does, the one-time notice it gives where
there is one (the notice links to the entry), the option that turns the 2.0 behaviour on early where there is one,
and what to change before 2.0. An entry with **Automatic fix: yes** is one `frontmcp upgrade` changes in your code for
you.

Entries are numbered `BC2-001` onward, apart from the 1.x catalog's `BC-001` to `BC-091` in
`BREAKING_CHANGES.v1.md`, so an id names one entry in both catalogs. Ids are never reused or renumbered: 1.x notices
link to their entry's anchor. An entry with **Status: planned** (`"status": "planned"` in the JSON) is a stub: it names
the change, its issue, and the 1.x notice or opt-in where there is one; the change's own pull request writes the full
entry and removes the status. The title of a planned entry can still change until a notice links to it.

---

## BC2-001: The built-in host serves every Node server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

In 2.0 the built-in `node:http` host serves every Node server, and the fallback to Express that 1.x keeps is removed (#1582). In 1.15 the built-in host serves a server whose routes and middleware are all FrontMCP's own (#1536), and Express serves the server when it has a route or middleware of its own (a `handler` route in `http.routes`, for example), or a path syntax only Express's router matches, or when the installed Express is one the built-in host cannot stand in for (Express 4 with body-parser 1, or `raw-body` or `content-type` not installed). Each case logs a one-time notice that names it and `future: { builtInHost: true }`. In 2.0, installing `@frontmcp/host-express` is the opt-in to Express: when it is installed the server uses it and logs that it did, and `hostFactory: expressHost(overrides?)` passes Express options explicitly. On the built-in host, an Express-only request or response member (`res.sendFile()`, `res.cookie()`, `res.type()`, `res.set()`, `req.ip`, `req.app`, ...) throws `HttpHostFeatureError`, naming the member and `npm i @frontmcp/host-express express cors`, and a route path whose syntax only Express's router matches is refused when the route is registered (use literal and `:name` segments). The Express host's code moves into `@frontmcp/host-express`; in 1.x the package re-exports the SDK's. `http.userContent` serves files through Express and needs `express` installed. To prepare in 1.15: set `future: { builtInHost: true }` in `@FrontMcp`, which turns on the 2.0 host now, and run your tests. Port a route that uses Express members to a web-standard `fetch` route (BC2-005), or set response headers with `res.setHeader()`; or install `@frontmcp/host-express` with `express` and `cors` and keep the Express host: `hostFactory: expressHost()` serves the server on it in 1.15 already, with no notice.

**Before:**

```typescript
// 1.x: a handler route, Express middleware or Express 4 makes Express serve the server, with a one-time notice
@FrontMcp({ http: { routes: [{ method: 'GET', path: '/report', handler: (req, res) => res.sendFile(reportPath) }] } })
```

**After:**

```typescript
// 2.0: the built-in host serves it, and res.sendFile() throws HttpHostFeatureError without @frontmcp/host-express
import { expressHost } from '@frontmcp/host-express'; // npm i @frontmcp/host-express express cors
@FrontMcp({ http: { hostFactory: expressHost(), routes: [{ method: 'GET', path: '/report', handler: (req, res) => res.sendFile(reportPath) }] } })
```

**Automatic fix:** no

## BC2-002: express, cors, raw-body and content-type are not peers of @frontmcp/sdk

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

`express`, `cors`, `raw-body` and `content-type` are required peers of `@frontmcp/sdk` in 1.x, and leave its peer dependencies in 2.0 (#1582), so a package manager stops installing them or asking for them. ESM servers then stop importing Express when the SDK loads. A server on the Express host lists `@frontmcp/host-express`, `express` and `cors` in its own dependencies, as the error for a missing Express member says. In 1.15 a server already runs on the built-in host with `express`, `cors` and `body-parser` missing; there the built-in host uses the `cors` package for `http.cors`, and stops at startup with `HttpHostFeatureError` (`npm i cors`) when `http.cors` is set and `cors` is not installed, and `http.userContent` needs `express`. To prepare: add the packages your server uses (`cors` for `http.cors`, and `express` with `@frontmcp/host-express` for the Express host) to your own `dependencies`.

**Before:**

```typescript
// 1.x: @frontmcp/sdk lists express, cors, raw-body and content-type as required peers
npm i @frontmcp/sdk express cors
```

**After:**

```typescript
// 2.0: a server on the built-in host installs the SDK; a server on the Express host installs Express with @frontmcp/host-express
npm i @frontmcp/sdk
npm i @frontmcp/sdk @frontmcp/host-express express cors
```

**Automatic fix:** no

## BC2-003: getHandler() returns a Node request listener

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `getHandler()` and `FrontMcpInstance.createHandler(config)` return the Express app, and in 1.15 they log a one-time notice that says so. In 2.0 they return a Node request listener `(req, res)` (#1582). `getRequestListener()` (on the server and on every host) and `FrontMcpInstance.createRequestListener(config)` return that listener now, with no notice; the listener from `createRequestListener()` has `close()`, which shuts the server down as `shutdown()` does. Use them where the handler is called as `(req, res)`, as `http.createServer()` and a Vercel function call it. Code that needs the Express app itself (`app.use()`, a wrapper that takes an Express app) installs `@frontmcp/host-express`: the server then runs on the Express host and `getHandler()` returns its app, as it does in 1.15 under `future: { builtInHost: true }`. Under that flag, without `@frontmcp/host-express`, `getHandler()` already returns the listener; with `hostFactory: expressHost()`, it returns the Express app with no notice. The entries `frontmcp build` generates for Vercel and Lambda get their handler from `createHandler()`, so those builds give the notice too.

**Before:**

```typescript
const app = await FrontMcpInstance.createHandler(config); // 1.x: the Express app, with a one-time notice in 1.15
```

**After:**

```typescript
const listener = await FrontMcpInstance.createRequestListener(config); // (req, res), with close(); no notice
http.createServer(listener).listen(3000);
```

**Automatic fix:** no

## BC2-004: Form bodies and Express 4 query strings are flat fields, and JSON must be UTF-8

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x, Express (`qs`) parses a form body (`application/x-www-form-urlencoded`), and under Express 4 a query string, into nested objects, and decodes JSON in a charset other than UTF-8. In 1.15 each of these requests is handed to Express and logs a one-time notice. In 2.0 the built-in host parses form fields and query strings as flat fields (`a[b]=1` stays the key `"a[b]"`), and answers JSON in another charset with `415 Unsupported Media Type` (#1582). A gzip, deflate or br body is decoded with `http.bodyLimit` applied to its decoded size (413 past it, 400 for data that does not decode, 415 for an unknown encoding), as Express decodes it in 1.x, so a compressed body gives no notice. To prepare: read nested form or query keys yourself (`"b[c]"`), and send JSON as UTF-8. `future: { builtInHost: true }` turns this on in 1.15.

**Before:**

```typescript
// 1.x, served by Express (qs): a=1&b[c]=2 -> { a: '1', b: { c: '2' } }
// Content-Type: application/json; charset=utf-16 -> decoded
```

**After:**

```typescript
// 2.0, on the built-in host: a=1&b[c]=2 -> { a: '1', 'b[c]': '2' }
// Content-Type: application/json; charset=utf-16 -> 415 Unsupported Media Type
```

**Automatic fix:** no

## BC2-005: Web-standard routes are the default style of http.routes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

1.15 adds web-standard routes to `http.routes` (#1593): `fetch: (request, { params, authSession }) => Response`. A `fetch` route answers the same on the built-in host, the Express host, `@frontmcp/host-express`, `createFetchHandler()` and the serverless builds, behind the same Host check, CORS, security headers, body limit, IP filter and auth as a `handler` route, and no host falls back to Express for it. In 2.0 web-standard routes become the default style, and the `ServerRequest`/`ServerResponse` style (`handler: (req, res, next)`) moves into `@frontmcp/host-express` (#1582). In 1.15 a `handler` route makes Express serve the server, with the notice `<method> <path> is the server's own, so Express serves every request`; a server whose own routes are all `fetch` routes stays on the built-in host. To prepare: write new routes with `fetch`, and port `handler` routes to it; a `handler` route that uses an Express member needs `@frontmcp/host-express` (BC2-001).

**Before:**

```typescript
routes: [{ method: 'GET', path: '/status/:id', handler: (req, res) => res.json({ id: req.params.id }) }];
```

**After:**

```typescript
routes: [
  { method: 'GET', path: '/status/:id', fetch: async (request, { params }) => Response.json({ id: params.id }) },
];
```

**Automatic fix:** no

## BC2-006: The landing page is on by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`http.landingPage` (#1600) answers a browser that opens the MCP URL (a `GET` on the MCP path whose `Accept` names `text/html` and not `text/event-stream`) with a page that shows the server's name, version and description, the tools an anonymous caller may list, and how to add the server to common MCP clients. It is off in 1.x and on by default in 2.0. MCP clients' requests are answered the same either way, and `/sse` and `/message` never get the page. 1.x gives no notice for it. To prepare: set `http.landingPage: true` to see the page now, or `false` to keep the 1.x answer in 2.0; `{ render }` serves a page of your own.

**Before:**

```typescript
// 1.x: a browser GET on the MCP path (Accept: text/html) gets an error unless http.landingPage is true
@FrontMcp({ http: { landingPage: true } })
```

**After:**

```typescript
// 2.0: it gets the landing page; landingPage: false keeps the 1.x answer
@FrontMcp({ http: { landingPage: false } })
```

**Automatic fix:** no

## BC2-007: FrontMCP alone sets the claims that tell a person from a machine

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

FrontMCP reads `gty`, `idtyp`, `client_id`, `azp`, `cid` and `appid` (with `sub`) to tell a person from a machine. In local mode the `claims` an `auth.authenticate()` verifier returns go into the token FrontMCP issues, so a verifier that copies claims from elsewhere can make a person's token read as a machine's. In 1.15 these claims still reach the token, and the first time a verifier returns one, a one-time notice names them (#1607). In 2.0 FrontMCP drops them from the verifier's `claims` before the token is issued, on sign-in and on refresh, so the principal comes only from claims FrontMCP sets, as `future: { reservedClaims: true }` does in 1.15. FrontMCP's own `client_credentials` tokens (`auth.clientCredentials`) keep `gty: 'client_credentials'` and their `client:<id>` subject. The set is exported from `@frontmcp/auth` as `PRINCIPAL_KIND_CLAIMS`. To prepare: give such a claim a name of your own (`upstream_client_id`) and read it under that name, then set the flag.

**Before:**

```typescript
// 1.x: the token reads as a machine, and a one-time notice names client_id
auth: { mode: 'local', authenticate: async () => ({ ok: true, sub: 'ada', claims: { client_id: 'ada' } }) }
```

**After:**

```typescript
// 2.0, or future: { reservedClaims: true } in 1.15: client_id is dropped and Ada signs in as a person
auth: { mode: 'local', authenticate: async () => ({ ok: true, sub: 'ada', claims: { upstream_client_id: 'ada' } }) }
```

**Automatic fix:** no

## BC2-008: Skills serve only the MCP Skills extension (SEP-2640)

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** medium

FrontMCP 1.15 serves the final MCP Skills extension (SEP-2640) beside the draft surface it served before (#1642): `skills/list` entries carry `uri`, `frontmatter` and a `resources` manifest and page with `cursor` and `nextCursor`, `skills/get` and `resources/directory/read` are served, and a skill registered at runtime whose name breaks the Agent Skills rules is published under a name derived from its id. 2.0 removes the draft surface (#1647): `skill://index.json` and its template and archive entries, the `experimental` copy of the capability, `notifications/skills/list_changed`, the `skills/list` params `offset`, `limit`, `tags`, `sortBy`, `sortOrder` and `includeHidden` and the result fields `id`, `name`, `description`, `tags`, `priority`, `bundleVersion`, `total` and `hasMore`, the name-form and id-form alias URIs of a skill, and the `_meta["io.modelcontextprotocol.skills/path"]` key. An unknown skill or directory answers `-32602` instead of `-32002` or `-32003`, the Agent Skills name and description rules are enforced on every registration path (Skilled OpenAPI bundles included), and `skillDir()` files are served byte-for-byte. A generated CLI's `skills list --output json`, which prints the `skill://index.json` document in 1.x with each skill's `skills/list` fields added to its entry, prints the `skills/list` entries in 2.0, and its `skills read <name>`, which reads the `SKILL.md` at the skill's name-form URI in 1.x as 1.15.0 did, reads the skill's published URI. In 1.15 `skill://index.json`, `notifications/skills/list_changed`, the legacy `skills/list` params and the alias URIs each log a one-time notice the first time they are used, and registering a skill whose name breaks the rules logs a warning with the URI it is published at. To prepare: list skills with `skills/list` and its cursor, fetch one with `skills/get`, read its files at the URIs its entry lists, watch `notifications/resources/list_changed`, and give skills you register at runtime names that follow the rules.

**Before:**

```typescript
// 1.x: the draft skills surface, with a one-time notice for each part
await client.readResource({ uri: 'skill://index.json' });
await client.request({ method: 'skills/list', params: { offset: 0, limit: 20 } });
```

**After:**

```typescript
// 2.0: the SEP-2640 surface, served in 1.15 already
const page = await client.request({ method: 'skills/list', params: { cursor } });
await client.readResource({ uri: page.skills[0].uri });
```

**Automatic fix:** no

## BC2-009: AuthProvidersAccessor requires the credential lifecycle methods

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

FrontMCP 1.15 adds `set()`, `rotate()`, `revoke()` and `revokeAll()` to `this.authProviders` (#1631). So that an object written against the 1.15.0 `AuthProvidersAccessor` (a test double, or an accessor of your own registered under `AUTH_PROVIDERS_ACCESSOR`) still compiles, they are on `AuthProvidersLifecycleAccessor`, which extends it, and `this.authProviders` is typed as that. In 2.0 the four methods join `AuthProvidersAccessor` itself, and `AuthProvidersLifecycleAccessor` stays as an alias. To prepare: give an object typed as `AuthProvidersAccessor` the four methods, or type it as `AuthProvidersLifecycleAccessor` now.

**Before:**

```typescript
// 1.x: compiles without the lifecycle methods
const accessor: AuthProvidersAccessor = {
  get,
  getMany,
  headers,
  headersMany,
  refresh,
  has,
  isRegistered,
  invalidate,
  invalidateAll,
  listProviders,
  listAvailable,
};
```

**After:**

```typescript
// 2.0: AuthProvidersAccessor also requires set, rotate, revoke and revokeAll
const accessor: AuthProvidersAccessor = { ...accessorOf115, set, rotate, revoke, revokeAll };
```

**Automatic fix:** no

## BC2-010: authProviders credentials go only to the origins their provider lists

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.15 `this.fetch(url, { credentials: { provider } })` sends a provider's credential to any URL the tool passes, unless the provider lists `origins` in `authProvidersVault`; with `origins`, a request to any other origin, or to a loopback, private or link-local address it does not list, is refused. At startup, 1.15 logs one notice per provider without `origins`. In 2.0 (#1693) a provider without `origins` sends its credential nowhere through `this.fetch()`. To prepare: give each provider the origins its credential is meant for (`https://api.example.com`, or `https://*.example.com` for every subdomain).

**Before:**

```typescript
// 1.x: the credential goes to any URL a tool passes
{ name: 'crm', scope: 'user', loading: 'lazy', factory }
```

**After:**

```typescript
// 2.0, and 1.15 with origins: the credential goes only to the listed origins
{ name: 'crm', scope: 'user', loading: 'lazy', factory, origins: ['https://api.crm.example'] }
```

**Automatic fix:** no

## BC2-011: A hook's answer to a tool call is the tool's output

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a hook's `ctx.respond(value)` on `tools:call-tool` sends `value` as a whole `CallToolResult`, so a hook that answers for the tool with its output value (as a cache that stored `toolContext.output` would) reaches the client with an empty `content` and no `structuredContent`, unchecked against the tool's `outputSchema`; `ctx.state.toolContext.respond(value)` finalizes the same value as the tool's output. In 1.15 the first such answer for a tool logs a one-time warning that names the tool and the option. In 2.0 a hook that answers before the call has an output (the tool did not run, or did not return) passes the tool's output: `finalize` checks it against `outputSchema` and builds `content` and `structuredContent` from it, as `future: { finalizeHookAnswers: true }` does in 1.15. A result with a `content` array is sent as it is either way, and answers after `finalize` (an `Around('finalize')` hook that redacts the result, `Will('fitAnswer')`) stay whole results. To prepare: answer with the tool's output, or with a complete result that has `content`, then set the flag.

**Before:**

```typescript
// 1.x: the value is sent as a whole result, so the client gets { id: 'T-1', content: [] }
@ToolHook.Will('execute') answer(ctx) { ctx.respond({ id: 'T-1', status: 'open' }); }
```

**After:**

```typescript
// 2.0, or future: { finalizeHookAnswers: true } in 1.15: checked against outputSchema, sent as content and structuredContent
@ToolHook.Will('execute') answer(ctx) { ctx.respond({ id: 'T-1', status: 'open' }); }
```

**Automatic fix:** no

## BC2-012: A flow name another class registered is refused

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `scope.registryFlows()` with a class whose name another class already registered, a built-in flow such as `tools:list-tools` included, replaces that flow. In 1.15 the replacement logs a one-time warning that names the flow and the option. In 2.0 it is refused with `FlowNameConflictError` and the registered flow stays, as `future: { uniqueFlowNames: true }` does in 1.15. Registering the same class again stays allowed. To prepare: give your flow a name of its own, or change a built-in flow with hooks on its stages, then set the flag.

**Before:**

```typescript
// 1.x: replaces the built-in tools/list flow, with a one-time warning
await scope.registryFlows(MyToolList); // @Flow({ name: 'tools:list-tools', ... })
```

**After:**

```typescript
// 2.0, or future: { uniqueFlowNames: true } in 1.15: refused with FlowNameConflictError
await scope.registryFlows(MyToolList); // give it a name of its own, or hook the stages of tools:list-tools
```

**Automatic fix:** no

## BC2-013: A streamed 2026-07-28 request closes once its stream ends

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Under MCP 2026-07-28 a request answered with an SSE stream (a tool call that reports progress or logs, `subscriptions/listen`) does its work while the host drains the stream, after `http:request` has returned. In 1.x the closing stages of `http:request` (`audit`, `metrics`, `releaseSemaphore`, `releaseQuota`, `finalize`) and their hooks run before the stream starts, so before the tool runs. In 1.15 the first such request with a hook on those stages logs a one-time warning that names the option. In 2.0 they run once the stream ends (drained, failed, or closed by the client), in the request's context, with their errors logged since the response is already sent, as `future: { finalizeAfterStream: true }` does in 1.15. A response that is not streamed is unchanged. To prepare: check that a hook on those stages does not rely on running before the tool, then set the flag.

**Before:**

```typescript
// 1.x: under 2026-07-28, runs before a streamed tool call's tool starts, with a one-time warning
@HttpHook.Did('finalize') audit(ctx) { recordRequest(ctx); }
```

**After:**

```typescript
// 2.0, or future: { finalizeAfterStream: true } in 1.15: runs once the stream ends, after the tool
@HttpHook.Did('finalize') audit(ctx) { recordRequest(ctx); }
```

**Automatic fix:** no

## BC2-014: An availableWhen value FrontMCP never reports fails startup

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `availableWhen` values are not checked: a value FrontMCP never reports for its axis (`runtime: ['nodejs']`, `os: ['macos']`) never matches, so the entry is unavailable everywhere. In 1.15 such an entry logs a one-time startup warning that names it, its values and the option. In 2.0 startup fails with `EntryValidationError`, as `future: { strictAvailableWhen: true }` does in 1.15. The axes checked are `os`, `platform`, `runtime`, `deployment`, `provider` and `target`; `env` takes any `NODE_ENV`. To prepare: use the values the environment reference lists, then set the flag.

**Before:**

```typescript
// 1.x: never available, with a one-time warning
@Tool({ name: 'export_to_disk', availableWhen: { runtime: ['nodejs'] } })
```

**After:**

```typescript
// 2.0, or future: { strictAvailableWhen: true } in 1.15: startup fails with EntryValidationError
@Tool({ name: 'export_to_disk', availableWhen: { runtime: ['node'] } })
```

**Automatic fix:** no

## BC2-015: Two available entries of one app under one name fail startup

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x two tools, or two prompts, of one app (or of the server) declared under the same name and both available raise no error: only the first is listed and called. In 1.15 such a pair logs a one-time startup warning that names the entry and the option. In 2.0 startup fails with `EntryValidationError`, as `future: { uniqueEntryNames: true }` does in 1.15. Versions of an entry whose `availableWhen` keeps them apart (a runtime each, or surfaces that do not overlap) stay allowed. To prepare: rename one of them, or make their `availableWhen` exclusive, then set the flag.

**Before:**

```typescript
// 1.x: only the first echo is listed and called, with a one-time warning
@App({ id: 'desk', tools: [EchoTool, OtherEchoTool] }) // both @Tool({ name: 'echo' })
```

**After:**

```typescript
// 2.0, or future: { uniqueEntryNames: true } in 1.15: startup fails with EntryValidationError
@App({ id: 'desk', tools: [EchoTool, OtherEchoTool] }) // give each its own name, or exclusive availableWhen
```

**Automatic fix:** no

## BC2-016: A throttle.storage with keys it does not read stops startup

**Package:** `@frontmcp/guard` | **Category:** change | **Severity:** low

`throttle.storage` takes a `StorageConfig` (`type`, `memory`, `redis`, `vercelKv`, `cloudflareKv`, `upstash`, `sqlite`, `prefix`, `fallback`), but its schema accepts any object, so the top-level `redis` shape (`{ provider: 'redis', host }`) is taken without a word and the storage is built from none of its keys: auto-detected, which without `REDIS_URL` is per-instance memory. In 1.15 such a config still starts the server, and the first guard built on it logs a one-time notice naming the keys. In 2.0 it stops startup with a `GuardError` (`GUARD_STORAGE_UNKNOWN_KEYS`), as `future: { strictThrottleStorage: true }` does in 1.15. To prepare: write the storage as `{ type: 'redis', redis: { config: { host } } }` (or `redis: { url }`), then set the flag.

**Before:**

```typescript
// 1.x: rate limits run on per-instance memory, and a one-time notice names provider and host
throttle: { enabled: true, storage: { provider: 'redis', host: 'redis.internal' } }
```

**After:**

```typescript
// 2.0, or future: { strictThrottleStorage: true } in 1.15: the StorageConfig shape
throttle: { enabled: true, storage: { type: 'redis', redis: { config: { host: 'redis.internal' } } } }
```

**Automatic fix:** no

## BC2-017: FrontMCP runs on the MCP SDK v2

**Package:** `@frontmcp/protocol` | **Category:** change | **Severity:** medium | **Status:** planned

`@frontmcp/protocol` moves from `@modelcontextprotocol/sdk` 1.x to the MCP SDK v2 (`@modelcontextprotocol/core`, `server` and `client`, with `node`) through a compatibility layer (#1475). Code that imports `@modelcontextprotocol/sdk` through FrontMCP's dependency stops finding it. 1.x: no notice, no `future` flag.

**Automatic fix:** no

## BC2-018: Capability values are typed as JSON objects

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

With the MCP SDK v2 types (#1475), the values in `ServerCapabilities` and `ClientCapabilities` are JSON objects, so assigning an interface or a `Record<string, unknown>` fails to compile. Types only. 1.x: no notice.

**Automatic fix:** no

## BC2-019: A tool's input-schema properties are typed as JSON values

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

With the MCP SDK v2 types (#1475), `inputSchema.properties` values are JSON values, not `object`. Types only. 1.x: no notice.

**Automatic fix:** no

## BC2-020: A request without a session id is answered 400

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

A JSON-RPC request other than `initialize` with no session id, on a server that needs one, is answered HTTP 400 instead of 200 (same `-32600` body). 1.15.2: opt-in `transport.sessions.missingSessionStatus: 400`; one warning names it (`libs/sdk/src/scope/flows/http.request.flow.ts`).

**Automatic fix:** no

## BC2-021: health.enabled: false keeps GET /health

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

With `health.enabled: false`, `GET /health` answers `{ status: 'ok' }` instead of 404. 1.15.2: opt-in `health.keepLegacyRoute: true` (`false` keeps the 404 without the warning); one startup warning (`LEGACY_HEALTH_ROUTE_OFF_WARNING`, `libs/sdk/src/health/health.routes.ts`).

**Automatic fix:** no

## BC2-022: PORT picks the frontmcp dev port before transport.http.port

**Package:** `frontmcp` | **Category:** change | **Severity:** low | **Status:** planned

`frontmcp dev` listens on `PORT` from the shell before `transport.http.port` in `frontmcp.config` (`--port` still wins). 1.15.2: opt-in `transport.http.preferEnvPort: true`; a one-time notice when the two differ (`libs/cli/src/commands/dev/dev.ts`).

**Automatic fix:** no

## BC2-023: A public server serves a JWT it does not verify as an anonymous caller

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium | **Status:** planned

In public mode a JWT the server does not verify (another issuer's, an expired one) is served as a request without a token instead of getting 401. 1.15.2: opt-in `auth.foreignTokens: 'anonymous'` (default `'reject'`); one warning (`libs/sdk/src/auth/flows/session.verify.flow.ts`).

**Automatic fix:** no

## BC2-024: Remote mode reads its provider's endpoints from the provider's metadata

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium | **Status:** planned

Remote mode takes the authorize, token, userinfo and JWKS endpoints it is not given from the provider's RFC 8414 or OpenID metadata, and startup fails without such a document. 1.15.2: opt-in `providerConfig.discoveryEnabled: true`; one warning (`libs/sdk/src/auth/instances/instance.local-primary-auth.ts`).

**Automatic fix:** no

## BC2-025: Remote mode's default for the provider's other claims changes

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low | **Status:** planned

Remote mode copies only `sub`, `email` and `name` from the provider's sign-in into FrontMCP's token; 2.0 changes this default (the new default is still to be decided). 1.15.2: `providerConfig.forwardClaims` (a list or a rename map); one warning the first time a provider sends other claims (`libs/sdk/src/auth/flows/oauth.provider-callback.flow.ts`).

**Automatic fix:** no

## BC2-026: The authProviders vault requires VAULT_SECRET

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium | **Status:** planned

`authProvidersVault` stops deriving its encryption key from `JWT_SECRET` when `VAULT_SECRET` is not set. 1.x: a one-time warning says 2.0 requires `VAULT_SECRET` (`libs/sdk/src/auth/vault/auth-providers.providers.ts`); set `VAULT_SECRET` to the value of `JWT_SECRET` to keep reading stored credentials. No `future` flag.

**Automatic fix:** no

## BC2-027: A production server sets auth explicitly

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high | **Status:** planned

A production server with no `auth` set (implicit `public` mode) fails startup with a message naming the setting; `mode: 'public'` stays available when written (#1633). Development and tests are unchanged. 1.x: a startup warning and a `future` flag are planned; neither is in 1.15.x yet.

**Automatic fix:** no

## BC2-028: A production server has a server-wide rate limit by default

**Package:** `@frontmcp/guard` | **Category:** change | **Severity:** medium | **Status:** planned

Production servers get a default server-wide `throttle` (rate and concurrency per caller); `throttle: { enabled: false }` opts out (#1633). 1.x: a startup warning and a `future` flag are planned; neither is in 1.15.x yet.

**Automatic fix:** no

## BC2-029: this.fetch refuses private, loopback and metadata addresses by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high | **Status:** planned

Without an allow rule, `this.fetch` refuses loopback, private, link-local and cloud metadata destinations, checked after DNS and on each redirect (#1645). 1.x: the opt-in egress lists and a warning per destination 2.0 would refuse are planned for 1.15.x (#1634); not in 1.15.2.

**Automatic fix:** no

## BC2-030: A thrown error and this.fail() give the same code and shape

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium | **Status:** planned

An error class decides its JSON-RPC code (`mcpErrorCode`) and `data.code` whether it is thrown or passed to `this.fail()`, in tools, resources, prompts and the task runner; a missing tasks extension answers `-32021`; an unknown workflow run answers like an unknown job run (#1704). 1.x: one-time warnings planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-031: create(), createDirect() and connect() see the HTTP authInfo

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium | **Status:** planned

In-process clients get the same `authInfo` keys as an HTTP client, and an explicit anonymous identity instead of the signed-in user `direct` when no `authContext` is given (#1705). 1.x: a warning planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-032: DirectMcpServer.callTool() returns isError results

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium | **Status:** planned

`DirectMcpServer.callTool()` returns tool errors as `isError` results, as `connect()` and MCP clients get them, instead of throwing `ToolNotFoundError`, `InvalidInputError` or `PublicMcpError` (#1705). 1.x: a warning planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-033: The LLM adapters return tool results in one shape

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

The OpenAI, LangChain and Vercel adapters return every tool result in one documented shape, where 1.x returns an object for `{ a: 1 }` and a JSON string for `{ text }` (#1705). 1.x: a warning planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-034: Server providers are shared across a server's endpoints

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium | **Status:** planned

A `@FrontMcp({ providers })` provider becomes one instance per server, as `@FrontMcp({ container })` does since 1.14, instead of one per endpoint with a standalone app or `splitByApp` (#1706, default to be confirmed). 1.x: a warning planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-035: An app's plugin hooks see only that app's entries

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium | **Status:** planned

An app's plugin list hooks see and filter only that app's entries, and its call hooks no longer run for tool names no app has (#1706, default to be confirmed). 1.x: a warning planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-036: servingMode 'hybrid' delivers what its name says

**Package:** `@frontmcp/ui` | **Category:** change | **Severity:** low | **Status:** planned

`servingMode: 'hybrid'` sends a code-free reference (`_meta["ui/component"]`), not the component; 2.0 either delivers the component or renames the mode (#1706, not decided). 1.x: a warning planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-037: An ESM app's default namespace is short

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium | **Status:** planned

An ESM app's tools are named under a short namespace (the unscoped package name, or none) instead of the full package name, as in `@acme/status-tools:get_status` (#1706, default to be confirmed). Tool names change. 1.x: a warning planned; none in 1.15.x yet.

**Automatic fix:** no

## BC2-038: Concurrent identical cache misses run once

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low | **Status:** planned

Concurrent identical calls that miss the cache wait for one execution (single-flight), in the memory and Redis stores (#1643). 1.15.x: opt-in `singleFlight: true` (`false` keeps each miss running); one startup notice (`plugins/plugin-cache/src/cache.plugin.ts`, `logDefaultsChangingIn2`).

**Automatic fix:** no

## BC2-039: The cache key holds the tenant and granted permissions

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** medium | **Status:** planned

The default identity key adds the caller's tenant and a hash of the granted scopes and authorities, so 1.x entries are missed once (#1644). 1.15.x: opt-in `keyBy: keyByGrants` or `partition: 'token'`; the same startup notice (`plugins/plugin-cache/src/cache.plugin.ts`).

**Automatic fix:** no

## BC2-040: ConfigPlugin lets the environment win over .env files

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

Without a schema, a `.env` value no longer beats a different value in the environment: the default `envPrecedence` becomes `'process'`, the order with a schema. 1.15.2: opt-in `envPrecedence: 'process' | 'file'`; one warning naming the variables (`libs/sdk/src/builtin/config/config.plugin.ts`).

**Automatic fix:** no

## BC2-041: ConfigPlugin applies a PORT from its .env files

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

A `PORT` in the plugin's `.env` / `.env.local` sets the server's port when the environment has none (an explicit `http.port` still wins). 1.15.2: opt-in `ConfigPlugin.init({ applyPort: true })` (`false` keeps 1.x without the warning); one startup warning (`libs/sdk/src/builtin/config/config.plugin.ts`).

**Automatic fix:** no

## BC2-042: OTEL_EXPORTER_OTLP_ENDPOINT alone exports traces

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

When `OTEL_EXPORTER_OTLP_ENDPOINT` (or the traces variable) is set and no TracerProvider is registered, startup registers one that exports to it. 1.15.2: opt-in `observability.tracing.exportFromEnv: true` (`false` keeps 1.x without the warning); one warning (`OTLP_ENDPOINT_IGNORED_WARNING`, `libs/sdk/src/scope/observability-scope.helper.ts`).

**Automatic fix:** no

## BC2-043: The Anthropic adapter keeps a thinking model's thinking blocks

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

The Anthropic adapter keeps `thinking` and `redacted_thinking` blocks and sends them back with the tool results, and retries without `temperature` when a model refuses it. 1.15.2: opt-in `keepThinking: true` (on `AnthropicAdapter` or the `llm` shorthand); one warning per behaviour (`libs/sdk/src/agent/adapters/anthropic.adapter.ts`).

**Automatic fix:** no

## BC2-044: Ready workflow steps start without waiting for their batch

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low | **Status:** planned

A workflow step starts as soon as its dependencies are done instead of waiting for the other steps started with it. 1.15.2: opt-in `startStepsWhenReady: true` on the workflow; one warning per workflow (`libs/sdk/src/workflow/engine/workflow.engine.ts`).

**Automatic fix:** no

## BC2-045: Optional parts of @frontmcp/sdk are optional peer dependencies

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high | **Status:** planned

Plugins, UI and widget tooling, storage drivers, the managed-mode package and OpenAPI tooling become optional peers, loaded on demand with an install hint (#1646). Code that relies on them being installed through the SDK adds them itself. 1.x: a startup notice naming the package to add is planned (#1623); not in 1.15.2.

**Automatic fix:** no

## BC2-046: Vercel KV storage is removed

**Package:** `@frontmcp/utils` | **Category:** removal | **Severity:** medium | **Status:** planned

The `vercelKv` storage and its `@vercel/kv` adapter are removed; use the `upstash` storage, which keeps a migrated store's REST URL and token. 1.x: a one-time warning (`VERCEL_KV_DEPRECATION`, `libs/utils/src/storage/adapters/vercel-kv.ts`). No `future` flag.

**Automatic fix:** no

## BC2-047: The pre-1.0 session options and transport.sessionMode are removed

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low | **Status:** planned

`@FrontMcp({ session })` and `transport.sessionMode`, ignored since 1.0, are removed from the options and fail validation. 1.x: a startup warning for each (`libs/sdk/src/transport/session-mode.check.ts`). No `future` flag.

**Automatic fix:** no

## BC2-048: Error classes nothing throws are removed

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low | **Status:** planned

`InvalidResourceUriError`, `SessionMissingError`, `RemoteDisconnectError`, `RemoteAuthorizationError`, `RemoteTransportError`, `RemoteUnsupportedTransportError`, `RemoteCapabilityNotSupportedError` and `RemoteConfigurationError` are removed. 1.x: `@deprecated` in their JSDoc only (`libs/sdk/src/errors/mcp.error.ts`, `remote.errors.ts`); no runtime notice.

**Automatic fix:** no

## BC2-049: The Orchestrated auth option aliases are removed

**Package:** `@frontmcp/auth` | **Category:** removal | **Severity:** low | **Status:** planned

`orchestratedLocalSchema`, `orchestratedRemoteSchema` and the `Orchestrated*Options` types, aliases of the `local`/`remote` ones, are removed. 1.x: `@deprecated` only (`libs/auth/src/options/orchestrated.schema.ts`); no runtime notice.

**Automatic fix:** no
