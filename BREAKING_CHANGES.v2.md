# Breaking Changes - FrontMCP v2.0.0

> Planned for 2.0 (#1582). Kept in agreement with `breaking-changes.v2.json`.

FrontMCP 1.15 changes none of this by default. Each entry says what 1.x does, the one-time notice it gives where
there is one (the notice links to the entry), the option that turns the 2.0 behaviour on early where there is one,
and what to change before 2.0. An entry with **Automatic fix: yes** is one `frontmcp upgrade` changes in your code for
you.

1.x gets no new options or notices for 2.0: 1.15.x takes no more fixes for now, so an entry without a 1.15 notice or
option is changed in 2.0 alone. The 1.15 `future` flags `builtInHost`, `reservedClaims`, `finalizeHookAnswers`,
`uniqueFlowNames`, `finalizeAfterStream`, `strictAvailableWhen`, `uniqueEntryNames` and `strictThrottleStorage`, and
the 1.15.9 flag `strictRequestHost`, become the 2.0 behaviour, and the 2.0 config no longer accepts them: a key under `future` logs one warning naming its
entry.

Entries are numbered `BC2-001` onward, apart from the 1.x catalog's `BC-001` to `BC-100` in
`BREAKING_CHANGES.v1.md`, so an id names one entry in both catalogs. Ids are never reused or renumbered: 1.x notices
link to their entry's anchor. An entry with **Status: planned** (`"status": "planned"` in the JSON) is a stub: it names
the change, its issue, and the 1.x notice or opt-in where there is one; the change's own pull request writes the full
entry and removes the status. The title of a planned entry can still change until a notice links to it.

---

## BC2-001: The built-in host serves every Node server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

In 1.x the built-in `node:http` host serves a server whose routes and middleware are all FrontMCP's own, and Express serves the server when it has a route or middleware of its own (a `handler` route in `http.routes`, for example), a path syntax only Express's router matches, or an installed Express the built-in host cannot stand in for (Express 4 with body-parser 1, or `raw-body` or `content-type` missing); 1.15 says so once and names `future: { builtInHost: true }`. In 2.0 the built-in host serves every Node server that sets no `http.hostFactory`, with no fallback to Express (#1582), and its startup line reads `MCP HTTP (node:http) on <host>:<port>`. Express is an explicit choice: `hostFactory: expressHost(overrides?)` from `@frontmcp/host-express` serves the server on the Express host, with the options the built-in host would get; installing the package alone changes nothing, so a package that arrives through another dependency never switches the host. On the built-in host an Express-only request or response member (`res.sendFile()`, `res.cookie()`, `res.type()`, `res.set()`, `req.ip`, `req.app`, ...) throws `HttpHostFeatureError`, naming the member and the Express host, and a route path whose syntax only Express's router matches is refused when it is registered (use literal and `:name` segments). The Express host's code lives in `@frontmcp/host-express` only: `hostKit().loadExpressHost()` and the `ExpressHostModule` type are gone from `@frontmcp/sdk` (import `ExpressHostAdapter`, `UserContentListener` and `DEFAULT_EXPRESS_BODY_LIMIT` from `@frontmcp/host-express`, and use `typeof import('@frontmcp/host-express')` for the module's type), and `http.userContent`, which serves files through Express, needs `@frontmcp/host-express`, `express` and `cors` installed, or `start()` throws `HttpHostFeatureError` naming them. `future.builtInHost` is no longer an option: a config that still sets it logs one warning naming this entry. Unchanged: FrontMCP's own routes and `fetch` routes answer as before, behind the same Host check, CORS, security headers, body limit and timeouts, and a `hostFactory` of your own works as in 1.x. To prepare: set `future: { builtInHost: true }` in 1.15 and run your tests. Port a route that uses Express members to a `fetch` route (BC2-005), or set headers with `res.setHeader()`; or keep Express with `hostFactory: expressHost()` (`npm i @frontmcp/host-express express cors`), which 1.15 serves with no notice.

**Before:**

```typescript
// 1.x: a handler route makes Express serve every request, with a one-time notice
@FrontMcp({ http: { routes: [{ method: 'GET', path: '/report', handler: (req, res) => res.sendFile(reportPath) }] } })
```

**After:**

```typescript
// 2.0: the built-in host serves it, and res.sendFile() throws HttpHostFeatureError; Express is an explicit choice
import { expressHost } from '@frontmcp/host-express'; // npm i @frontmcp/host-express express cors
@FrontMcp({ http: { hostFactory: expressHost(), routes: [{ method: 'GET', path: '/report', handler: (req, res) => res.sendFile(reportPath) }] } })
```

**Automatic fix:** no

## BC2-002: express, cors, raw-body and content-type are not peers of @frontmcp/sdk

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

`express`, `cors`, `raw-body` and `content-type` are required peers of `@frontmcp/sdk` in 1.x, and leave its peer dependencies in 2.0 (#1582), with `@types/cors` leaving its dependencies, so a package manager stops installing them or asking for them. The SDK imports none of them: the built-in host answers `http.cors` itself, with the headers and the 204 preflight the `cors` package sends (the same `origin` forms, `credentials`, and a `maxAge` of 300 seconds unless set), and the legacy SSE transport reads a message body itself and takes UTF-8 JSON only (`application/json` with no charset or a `utf-8` one, quoted or not, whatever its other parameters), answering 400 for another content type or charset as the HTTP hosts do (BC2-004). A server on the Express host, or one that sets `http.userContent`, lists `@frontmcp/host-express`, `express` and `cors` in its own dependencies. In 1.15 a server already runs on the built-in host with `express`, `cors` and `body-parser` missing, but `http.cors` there needs the `cors` package (`HttpHostFeatureError` at startup without it). To prepare: if your code imports `express`, `cors`, `raw-body` or `content-type` itself, add it to your own `dependencies`; to keep the Express host, add `@frontmcp/host-express`, `express` and `cors`.

**Before:**

```typescript
// 1.x: @frontmcp/sdk lists express, cors, raw-body and content-type as required peers
npm i @frontmcp/sdk express cors
```

**After:**

```typescript
// 2.0: a server on the built-in host installs the SDK alone, CORS included; the Express host comes with its own package
npm i @frontmcp/sdk
npm i @frontmcp/sdk @frontmcp/host-express express cors
```

**Automatic fix:** no

## BC2-003: getHandler() returns a Node request listener

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `getHandler()` and `FrontMcpInstance.createHandler(config)` return the Express app, and 1.15 logs a one-time notice that says so. In 2.0, on the built-in host, they return the Node request listener `(req, res)` that `getRequestListener()` and `FrontMcpInstance.createRequestListener(config)` return (#1582). On the Express host (`hostFactory: expressHost()`) they return the Express app, as before. The entries `frontmcp build` generates need no change: the Lambda entry passes the handler to `@codegenie/serverless-express`, which calls a function as `(req, res)` (checked with 5.0.0: the MCP endpoint, routes and form bodies answer), and Vercel calls the handler as `(req, res)`. `createRequestListener()` is unchanged: its listener has `close()`, which shuts the server down as `shutdown()` does. To prepare: where code calls `app.use()` on the handler, or hands it to a wrapper that takes an Express app, serve the server on `hostFactory: expressHost()`; where the handler is called as `(req, res)`, nothing changes.

**Before:**

```typescript
const app = await FrontMcpInstance.createHandler(config); // 1.x: the Express app, with a one-time notice in 1.15
app.use(myMiddleware);
```

**After:**

```typescript
const listener = await FrontMcpInstance.createHandler(config); // 2.0: (req, res) on the built-in host
http.createServer(listener).listen(3000);
// the Express app, for app.use(): @FrontMcp({ http: { hostFactory: expressHost() } })
```

**Automatic fix:** no

## BC2-004: Form bodies and Express 4 query strings are flat fields, and JSON must be UTF-8

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x Express (`qs`) parses a form body (`application/x-www-form-urlencoded`), and under Express 4 a query string, into nested objects, and decodes JSON in a charset other than UTF-8; 1.15 hands each such request to Express with a one-time notice. In 2.0 the built-in host parses form fields and query strings as flat fields (`a[b]=1` stays the key `"a[b]"`, and a repeated field is an array), and every host answers JSON, and a form, in another charset with `415 Unsupported Media Type` (#1582). A gzip, deflate or br body is decoded with `http.bodyLimit` applied to its decoded size (413 past it, 400 for data that does not decode, 415 for an unknown encoding), as Express decodes it in 1.x. The Express host (`hostFactory: expressHost()`) parses fields and query strings as before. To prepare: read nested form or query keys yourself (`"b[c]"`), and send JSON as UTF-8.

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

1.15 adds web-standard routes to `http.routes` (#1593): `fetch: (request, { params, authSession }) => Response`, which answer the same on the built-in host, the Express host, `createFetchHandler()` and the serverless builds, behind the same Host check, CORS, security headers, body limit, IP filter and auth as a `handler` route. In 1.x a `handler` route makes Express serve the server, with a one-time notice in 1.15. In 2.0 `fetch` is the default style (#1582): the JSDoc, the skills catalog and the examples write `fetch` routes. A `handler: (req, res, next)` route still runs on the built-in host with FrontMCP's `ServerRequest` and `ServerResponse` (`status()`, `json()`, `send()`, `redirect()`, and Node's `setHeader()`, `write()` and `end()`), and no longer makes Express serve the server; an Express member on it throws `HttpHostFeatureError` (BC2-001), and Express's own `req` and `res` come with the Express host. On the Node hosts a `fetch` route answers `400` to a request whose path has a `.` or `..` segment or a `\`, which a URL would hold as another path. To prepare: write new routes with `fetch`, and port `handler` routes to it; keep a `handler` route that needs Express members on `hostFactory: expressHost()`.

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

FrontMCP reads `gty`, `idtyp`, `client_id`, `azp`, `cid` and `appid` (with `sub`) to tell a person from a machine. In local mode the `claims` an `auth.authenticate()` verifier returns go into the token FrontMCP issues, so a verifier that copies claims from elsewhere can make a person's token read as a machine's. In 1.15 these claims still reach the token, and the first time a verifier returns one, a one-time notice names them (#1607). In 2.0 FrontMCP drops them from the verifier's `claims` before the token is issued, on sign-in and on refresh, so the principal comes only from claims FrontMCP sets, as `future: { reservedClaims: true }` does in 1.15. FrontMCP's own `client_credentials` tokens (`auth.clientCredentials`) keep `gty: 'client_credentials'` and their `client:<id>` subject. The set is exported from `@frontmcp/auth` as `PRINCIPAL_KIND_CLAIMS`. To prepare: give such a claim a name of your own (`upstream_client_id`) and read it under that name, then set the flag. 2.0 no longer accepts `future.reservedClaims`: a config that still sets it starts, with one warning naming this entry, and a TypeScript config fails to compile. `reservePrincipalClaims()` from `@frontmcp/auth` takes the claims alone and always drops them, and its `ReservePrincipalClaimsOptions` type is removed.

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

FrontMCP 1.15 serves the final MCP Skills extension (SEP-2640) beside the draft surface it served before (#1642): `skills/list` entries carry `uri`, `frontmatter` and a `resources` manifest and page with `cursor` and `nextCursor`, `skills/get` and `resources/directory/read` are served, and a skill registered at runtime whose name breaks the Agent Skills rules is published under a name derived from its id. 2.0 removes the draft surface (#1647): `skill://index.json` and its template and archive entries, the `experimental` copy of the capability, `notifications/skills/list_changed`, the `skills/list` params `offset`, `limit`, `tags`, `sortBy`, `sortOrder` and `includeHidden` and the result fields `id`, `name`, `description`, `tags`, `priority`, `bundleVersion`, `total` and `hasMore`, the name-form and id-form alias URIs of a skill, and the `_meta["io.modelcontextprotocol.skills/path"]` key. An unknown skill or directory, and one the caller may not read, answers `-32602` (`SkillResourceNotFoundError`, `data.code` `RESOURCE_NOT_FOUND`) instead of `-32002` or `-32003`. The Agent Skills name and description rules are enforced on every registration path: a `@Skill`, `skillDir()` or runtime skill that breaks them is refused, a Skilled OpenAPI bundle that breaks them is rolled back and the bundle before it kept, and an external provider's skill that breaks them is not served. `skillDir()` files, `SKILL.md` included, are served byte-for-byte, and the digests in an entry's `resources` are taken from those bytes. With a read-only external provider, `skills/list` lists the registered skills beside the provider's. A generated CLI's `skills list --output json`, which prints the `skill://index.json` document in 1.x with each skill's `skills/list` fields added to its entry, prints the `skills/list` entries in 2.0, and its `skills read <name>`, which reads the `SKILL.md` at the skill's name-form URI in 1.x as 1.15.0 did, reads the skill's published URI. In 1.15 `skill://index.json`, `notifications/skills/list_changed`, the legacy `skills/list` params and the alias URIs each log a one-time notice the first time they are used, and registering a skill whose name breaks the rules logs a warning with the URI it is published at. To prepare: list skills with `skills/list` and its cursor, fetch one with `skills/get`, read its files at the URIs its entry lists, watch `notifications/resources/list_changed`, and give skills you register at runtime names that follow the rules.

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

In 1.15 `this.fetch(url, { credentials: { provider } })` sends a provider's credential to any URL the tool passes, unless the provider lists `origins` in `authProvidersVault`; with `origins`, a request to any other origin, or to a loopback, private or link-local address it does not list, is refused. At startup 1.15 logs, per provider without `origins`: `authProvidersVault provider "<name>" lists no origins, so this.fetch() sends its credential to any origin a tool asks for`. In 2.0 (#1693) a provider without `origins`, or with an empty list, sends its credential nowhere through `this.fetch()`: the request is refused before the credential is resolved, with `CredentialOriginNotAllowedError` (now an `@frontmcp/auth` error with the code `CREDENTIAL_ORIGIN_NOT_ALLOWED`, masked in production), whose message names `origins`. The refusal comes on first use, since only the tool's code knows which providers it passes to `this.fetch()`; the startup notice is gone. Unchanged: a provider read only through `this.authProviders.get()` or `headers()` needs no `origins`, a provider with `origins` works as in 1.15, and loopback, private and link-local addresses are still refused unless an entry lists the exact origin (`fetch.egress`, BC2-028, also applies). `providerHeadersCredentials()` takes `originsOf` as a required argument. To prepare: for each provider the 1.15 notice names, find the `this.fetch()` calls that pass it and list their origins: `https://api.example.com`, or `https://*.example.com` for every subdomain; a provider no `this.fetch()` passes needs nothing.

**Before:**

```typescript
// 1.x: the credential goes to any URL a tool passes
{ name: 'crm', scope: 'user', loading: 'lazy', factory }
```

**After:**

```typescript
// 2.0: the credential goes only to the listed origins; without origins, this.fetch() refuses it
{ name: 'crm', scope: 'user', loading: 'lazy', factory, origins: ['https://api.crm.example'] }
// this.fetch('https://api.crm.example/contacts', { credentials: { provider: 'crm' } }) sends it
// this.fetch('https://other.example/', { credentials: { provider: 'crm' } }) -> CREDENTIAL_ORIGIN_NOT_ALLOWED
```

**Automatic fix:** no

## BC2-011: A hook's answer to a tool call is the tool's output

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a hook's `ctx.respond(value)` on `tools:call-tool` sends `value` as a whole `CallToolResult`, so a hook that answers for the tool with its output value (as a cache that stored `toolContext.output` would) reaches the client with an empty `content` and no `structuredContent`, unchecked against the tool's `outputSchema`; `ctx.state.toolContext.respond(value)` finalizes the same value as the tool's output. In 1.15 the first such answer for a tool logs a one-time warning that names the tool and the option. In 2.0 a hook that answers before the call has an output (the tool did not run, or did not return) passes the tool's output: `finalize` checks it against `outputSchema` and builds `content` and `structuredContent` from it, as `future: { finalizeHookAnswers: true }` does in 1.15. A result with a `content` array stays a whole result either way: on a tool with an object `outputSchema`, 2.0 checks its `structuredContent` as it checks a result the tool returns, so one without it is refused unless `validateStructuredContent` is `'warn'`. Answers after `finalize` (an `Around('finalize')` hook that redacts the result, `Will('fitAnswer')`) stay whole results. To prepare: answer with the tool's output, or with a complete result that has `content`, then set the flag. 2.0 no longer accepts `future.finalizeHookAnswers`: a config that still sets it starts, with one warning naming this entry, and a TypeScript config fails to compile.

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

In 1.x `scope.registryFlows()` with a class whose name another class already registered, a built-in flow such as `tools:list-tools` included, replaces that flow. In 1.15 the replacement logs a one-time warning that names the flow and the option. In 2.0 it is refused with `FlowNameConflictError` and the registered flow stays, as `future: { uniqueFlowNames: true }` does in 1.15. Registering the same class again stays allowed. To prepare: give your flow a name of its own, or change a built-in flow with hooks on its stages, then set the flag. 2.0 no longer accepts `future.uniqueFlowNames`: a config that still sets it starts, with one warning naming this entry, and a TypeScript config fails to compile.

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

Under MCP 2026-07-28 a request answered with an SSE stream (a tool call that reports progress or logs, `subscriptions/listen`) does its work while the host drains the stream, after `http:request` has returned. In 1.x the closing stages of `http:request` (`audit`, `metrics`, `releaseSemaphore`, `releaseQuota`, `finalize`) and their hooks run before the stream starts, so before the tool runs. In 1.15 the first such request with a hook on those stages logs a one-time warning that names the option. In 2.0 they run once the stream ends (drained, failed, or closed by the client), in the request's context, with their errors logged since the response is already sent, as `future: { finalizeAfterStream: true }` does in 1.15. A response that is not streamed is unchanged. To prepare: check that a hook on those stages does not rely on running before the tool, then set the flag. 2.0 no longer accepts `future.finalizeAfterStream`: a config that still sets it starts, with one warning naming this entry, and a TypeScript config fails to compile.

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

In 1.x `availableWhen` values are not checked: a value FrontMCP never reports for its axis (`runtime: ['nodejs']`, `os: ['macos']`) never matches, so the entry is unavailable everywhere. In 1.15 such an entry logs a one-time startup warning that names it, its values and the option. In 2.0 startup fails with `EntryValidationError`, as `future: { strictAvailableWhen: true }` does in 1.15. The axes checked are `os`, `runtime`, `deployment`, `provider` and `target` (`platform` is removed, BC2-182); `env` takes any `NODE_ENV`. To prepare: use the values the environment reference lists, then set the flag. 2.0 no longer accepts `future.strictAvailableWhen`: a config that still sets it starts, with one warning naming this entry, and a TypeScript config fails to compile.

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

In 1.x two tools, or two prompts, of one app (or of the server) declared under the same name and both available raise no error: only the first is listed and called. In 1.15 such a pair logs a one-time startup warning that names the entry and the option. In 2.0 startup fails with `EntryValidationError`, as `future: { uniqueEntryNames: true }` does in 1.15; a tool `Tool.esm()` or `Tool.remote()` loads counts like a local one. Versions of an entry whose `availableWhen` keeps them apart (a runtime each, or surfaces that do not overlap) stay allowed. To prepare: rename one of them, or make their `availableWhen` exclusive, then set the flag. 2.0 no longer accepts `future.uniqueEntryNames`: a config that still sets it starts, with one warning naming this entry, and a TypeScript config fails to compile.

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

`throttle.storage` takes a `StorageConfig` (`type`, `memory`, `redis`, `vercelKv`, `cloudflareKv`, `upstash`, `sqlite`, `prefix`, `fallback`), but its schema accepts any object, so the top-level `redis` shape (`{ provider: 'redis', host }`) is taken without a word and the storage is built from none of its keys: auto-detected, which without `REDIS_URL` is per-instance memory. In 1.15 such a config still starts the server, and the first guard built on it logs a one-time notice naming the keys. In 2.0 it stops startup with a `GuardError` (`GUARD_STORAGE_UNKNOWN_KEYS`), as `future: { strictThrottleStorage: true }` does in 1.15. To prepare: write the storage as `{ type: 'redis', redis: { config: { host } } }` (or `redis: { url }`), then set the flag. 2.0 no longer accepts `future.strictThrottleStorage`: a config that still sets it starts, with one warning naming this entry, and a TypeScript config fails to compile. The guard's `createGuardManager()` always refuses such a config, and its `rejectUnknownStorageKeys` argument is removed.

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

**Package:** `@frontmcp/protocol` | **Category:** change | **Severity:** medium

FrontMCP 2.0 depends on the official MCP TypeScript SDK v2 (`@modelcontextprotocol/core` and `@modelcontextprotocol/server` 2.6.0, and `@modelcontextprotocol/client` 2.5.0 or a later 2.x, an optional peer: BC2-163) instead of `@modelcontextprotocol/sdk` 1.32 (#1475). Code that imports `@modelcontextprotocol/sdk` without listing it in its own dependencies found it through FrontMCP and no longer does: import MCP types from `@frontmcp/sdk`, or add the package you use to your dependencies. A prompt generated by `@frontmcp/nx-plugin` before 2.0 imports `GetPromptResult` that way. The v2 packages replace v1 and the dependencies only it used (`ajv`, `ajv-formats`, `zod-to-json-schema`, `express-rate-limit` and six more): with FrontMCP's own dependencies a fresh install has 95 packages and 33.8 MB instead of 102 and 28.3 MB, larger because the v2 packages ship source maps. What stays the same: every protocol revision FrontMCP serves (2024-11-05 HTTP+SSE through 2026-07-28) and every transport; a missing resource still answers `-32002` on 2025-era sessions, although the SDK v2 itself sends `-32602`, the 2026-07-28 code; an error FrontMCP throws keeps its `MCP error <code>: ` message; `CallToolResult.structuredContent` stays an object in FrontMCP's types (the SDK v2 types it as any JSON value). `McpClient` from `@frontmcp/testing` is the SDK v2 client: `listTools()`, `listResources()`, `listResourceTemplates()` and `listPrompts()` called without params return every page; an error it builds from a server's error response has the server's message without the `MCP error <code>: ` prefix; and a request that times out fails with an `SdkError` whose `code` is `REQUEST_TIMEOUT` instead of `-32001`. 1.x gives no notice and has no `future` flag for this. To prepare in 1.15: import MCP types from `@frontmcp/sdk` (or `@frontmcp/protocol`) rather than `@modelcontextprotocol/sdk`, and list any MCP SDK package your own code imports in your dependencies.

**Before:**

```typescript
import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js'; // found through FrontMCP's dependency on v1
```

**After:**

```typescript
import type { GetPromptResult } from '@frontmcp/sdk';
```

**Automatic fix:** no

## BC2-018: Capability values are typed as JSON objects

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

With the MCP SDK v2 types (#1475), `ServerCapabilities` and `ClientCapabilities` (and the `capabilities` of an `InitializeResult`) type the values of `experimental`, `extensions`, `logging` and `completions` as JSON objects: string keys, JSON values. In 1.x they are `object` or `Record<string, unknown>`. Assigning a `Record<string, unknown>`, or an interface (an interface has no implicit index signature), fails with TS2322: declare the value with a `type` alias of JSON-typed fields, or type it as a JSON object. Reading capabilities is unchanged, and nothing changes at runtime. 1.x gives no notice.

**Before:**

```typescript
interface AcmeSettings {
  region: string;
}
const capabilities: ServerCapabilities = { experimental: { acme: settings } }; // settings: AcmeSettings or Record<string, unknown>
```

**After:**

```typescript
type AcmeSettings = { region: string };
const capabilities: ServerCapabilities = { experimental: { acme: settings } }; // settings: AcmeSettings, a type alias of JSON values
```

**Automatic fix:** no

## BC2-019: A tool's input-schema properties are typed as JSON values

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

With the MCP SDK v2 types (#1475), the values of a tool's `inputSchema.properties` in `ListToolsResult` (and the MCP `Tool` type) are JSON values; in 1.x they are `object`. A property map typed `Record<string, object>` or `Record<string, unknown>` no longer compiles: give it JSON-typed values, or a literal. Tools declared with `@Tool` and zod are unaffected, and so is reading a `tools/list` result. `DirectMcpServer.registerTool()` still refuses a property schema that is not an object, as in 1.x. 1.x gives no notice.

**Before:**

```typescript
const properties: Record<string, object> = { a: { type: 'number' } };
const result: ListToolsResult = { tools: [{ name: 'add', inputSchema: { type: 'object', properties } }] };
```

**After:**

```typescript
const properties = { a: { type: 'number' } }; // JSON values
const result: ListToolsResult = { tools: [{ name: 'add', inputSchema: { type: 'object', properties } }] };
```

**Automatic fix:** no

## BC2-020: A request without a session id is answered 400

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A JSON-RPC request other than `initialize` with no session id, on a server that needs one, is answered HTTP 400 instead of 200, as the MCP spec says a server SHOULD (#1704). The body is the JSON-RPC error `-32600` `Session not initialized`, now with `data.code: SESSION_NOT_INITIALIZED` and `data.errorId` (and the same `data.transport` / `data.expected` as before). `transport.sessions.missingSessionStatus` defaults to `400`; `200` keeps the 1.x status, and the 1.x warning about the default is gone. To change: a client that sent requests before `initialize` and read a 200 reads a 400 with the same JSON-RPC error; a server whose clients need the 200 sets `missingSessionStatus: 200`.

**Before:**

```typescript
// 1.x: POST / { "jsonrpc": "2.0", "id": 7, "method": "tools/list" } without Mcp-Session-Id
// HTTP 200 (and a one-time warning naming transport.sessions.missingSessionStatus)
{ "jsonrpc": "2.0", "id": 7,
  "error": { "code": -32600, "message": "Session not initialized — send `initialize` first",
             "data": { "transport": "streamable-http", "expected": "initialize" } } }
```

**After:**

```typescript
// 2.0: the same request
// HTTP 400
{ "jsonrpc": "2.0", "id": 7,
  "error": { "code": -32600, "message": "Session not initialized — send `initialize` first",
             "data": { "transport": "streamable-http", "expected": "initialize", "code": "SESSION_NOT_INITIALIZED",
                       "errorId": "err_3c", "timestamp": "2026-12-04T10:00:00.000Z" } } }
// To keep HTTP 200:
@FrontMcp({ transport: { sessions: { missingSessionStatus: 200 } } })
```

**Automatic fix:** no

## BC2-021: health.enabled: false keeps GET /health

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `health.enabled: false` turns off `/healthz` and `/readyz` and also the legacy `GET /health`, although the option's documentation said `/health` stays; in 1.15.2 `health.keepLegacyRoute: true` keeps it, and without the option startup logs a one-time warning. In 2.0 `health.enabled: false` keeps `GET /health`, answering `{ status: 'ok' }` without running a probe, on the Node server and on the fetch handler, with no warning; `/healthz` and `/readyz` still answer 404. `keepLegacyRoute: false` turns `/health` off too, as 1.x did. A server with health on is unchanged. To prepare: if a load balancer or probe must see 404 on `/health` while health is off, set `keepLegacyRoute: false`.

**Before:**

```typescript
// 1.x: GET /health → 404
health: {
  enabled: false;
}
```

**After:**

```typescript
// 2.0: GET /health → 200 { status: 'ok' }; /healthz and /readyz → 404
health: {
  enabled: false;
} // keepLegacyRoute: false keeps the 1.x 404
```

**Automatic fix:** no

## BC2-022: One port precedence, with the process environment first

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the port comes from three options that each settle part of the order: `@FrontMcp({ http: { port } })` wins over `PORT`; ConfigPlugin applies a `.env` `PORT` only with `applyPort: true` (1.15.2); `frontmcp dev` puts `transport.http.port` from frontmcp.config ahead of `PORT` unless `transport.http.preferEnvPort: true` (1.15.2); and a built server takes a deployment's `server.http.port` as its `PORT`. 2.0 has one order, most important first: 1. `frontmcp dev --port`; 2. `PORT` in the process environment; 3. a `PORT` in `.env` or `.env.local` (applied by ConfigPlugin, or loaded by `frontmcp dev`); 4. `@FrontMcp({ http: { port } })`; 5. the CLI config port (`transport.http.port`, or a deployment's `server.http.port`); 6. the default, 3000. This is the twelve-factor order: platforms such as Cloud Run, Railway and Heroku set `PORT`, and it now wins over a port in code. The CLI passes `--port` (and a `PORT` it found) to the server as `PORT`, and the CLI config port as `FRONTMCP_HTTP_PORT`, which the server reads below `http.port`. It replaces three options: `transport.http.preferEnvPort` is removed from the CLI config type and ignored, with a notice from `frontmcp dev` naming this entry; ConfigPlugin's `applyPort` is removed and ignored, with one warning naming this entry (a `.env` `PORT` always applies unless the environment has one); and ConfigPlugin's `envPrecedence` defaults to `'process'` without a schema too, as it already did with one, with no warning (`'file'` keeps the 1.x order for `ConfigService`; the port follows the environment either way). The `frontmcp dev --stdio` bridge still sets the port it proxies to, and a port `frontmcp dev --auto-port` picked because the requested one was busy goes as `PORT` too, as does the port a `frontmcp dev --tunnel` forwards to. To prepare: if your server must listen on the port in code although the environment sets `PORT`, unset `PORT` for it, or remove the port from code and set `PORT`.

| Order | Source                                                         | Reaches the server as   |
| ----- | -------------------------------------------------------------- | ----------------------- |
| 1     | `frontmcp dev --port`                                          | `PORT`                  |
| 2     | `PORT` in the process environment                              | `PORT`                  |
| 3     | `PORT` in `.env` / `.env.local` (ConfigPlugin, `frontmcp dev`) | `PORT`, when 2 is unset |
| 4     | `@FrontMcp({ http: { port } })`                                | the option              |
| 5     | `transport.http.port` or a deployment's `server.http.port`     | `FRONTMCP_HTTP_PORT`    |
| 6     | the default                                                    | 3000                    |

**Before:**

```typescript
// 1.x: listens on 3100; PORT=8080 from the platform is ignored
@FrontMcp({ http: { port: 3100 } }) // and ConfigPlugin.init({ applyPort: true }), transport.http.preferEnvPort: true
```

**After:**

```typescript
// 2.0: listens on 8080 (--port > PORT > .env PORT > http.port > CLI config port > 3000)
@FrontMcp({ http: { port: 3100 } }) // used when neither --port nor PORT (environment or .env) is set
```

**Automatic fix:** no

## BC2-023: A token from another issuer is anonymous only where anonymous callers are admitted

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

In public mode a request whose bearer is a JWT the server does not verify (signed by another issuer, expired, or for another resource) is answered 401 in 1.x. In 1.15.2 `auth.foreignTokens: 'anonymous'` serves it as an anonymous caller instead, and without the option the first 401 logs a one-time warning. In 2.0 `foreignTokens` takes a new default, `'auto'`, and applies only to a foreign token: a JWT from an issuer the server does not know, which it cannot verify. Such a request is served as an anonymous caller, exactly as one without a token, when the server admits anonymous callers, and otherwise answered 401 with `WWW-Authenticate`, so an MCP client starts its OAuth flow instead of getting a refusal it cannot recover from. A public server admits anonymous callers unless its `publicAccess` lists no tool and no prompt. An anonymous caller never gets more than one: the JWT's subject, roles and scopes count for nothing, and what `publicAccess` keeps from anonymous callers stays refused. A JWT of the server's own that fails a check is invalid, not foreign: one whose signature checks out under the server's key (`JWT_SECRET` or `signKey`) but that is issued for another resource, expired, not yet valid, without `exp`, or names another issuer, and one that names this server as its issuer but does not verify. The MCP authorization spec has a server reject a token that was not issued for it, so such a request is answered 401 with `WWW-Authenticate: Bearer error="invalid_token"` under every setting, `'anonymous'` included; in 1.15.2 `'anonymous'` served it as an anonymous caller. `'reject'` (always 401) and `'anonymous'` (a foreign token is always anonymous) stay as explicit values, and a JWT the server verifies is honored as before. No warning is logged in 2.0. To prepare: if a client must see 401 for a token the server does not verify, set `foreignTokens: 'reject'`; if a client sends the server's own tokens issued for another resource, or expired ones, have it get a token for this server, since none of them is served any more.

**Before:**

```typescript
// 1.x: Authorization: Bearer <JWT from https://other-issuer.example.com>
HTTP 401 WWW-Authenticate: Bearer realm="...", error="invalid_token"
```

**After:**

```typescript
// 2.0 (foreignTokens: 'auto'): served as an anonymous caller, as without a token;
// 401 with WWW-Authenticate when publicAccess admits no tool and no prompt, or with foreignTokens: 'reject'
auth: { mode: 'public', publicAccess: { tools: ['whoami'] } }

// 2.0, every foreignTokens setting: Authorization: Bearer <JWT signed with JWT_SECRET, aud https://billing.example.com>
HTTP 401 WWW-Authenticate: Bearer resource_metadata="...", error="invalid_token", error_description="Token audience does not match this resource"
```

**Automatic fix:** no

## BC2-024: Remote mode reads its provider's endpoints from the provider's metadata

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x remote mode takes each provider endpoint `providerConfig` does not set as the provider URL followed by `/authorize`, `/token`, `/userinfo` or `/.well-known/jwks.json`; in 1.15.2 `providerConfig.discoveryEnabled: true` reads them from the provider's RFC 8414 or OpenID metadata, and without the option startup logs a one-time warning. In 2.0 remote mode reads the endpoints it is not given from that metadata (the document whose `issuer` is `provider`) by default, and startup fails when no such document is found or it names an http endpoint for an https provider. A server whose `providerConfig` sets `authEndpoint`, `tokenEndpoint`, `userInfoEndpoint` and `jwksUri` (or `jwks`) fetches nothing, and an endpoint the config sets still overrides the discovered one. `discoveryEnabled: false` keeps the 1.x appended paths, with no warning; `true` always reads the metadata. Transparent mode is unchanged. `discoveryEnabled` and `forwardClaims` are now on the `ProviderConfig` type too. `providerConfig.forwardClaims` does not change: unset, no provider claim beyond `sub`, `email` and `name` reaches FrontMCP's token, so identity-provider data stays out of it unless listed, and the line that says so is logged at debug level instead of as a warning. To prepare: check that your provider publishes its metadata, or set the endpoints, or `discoveryEnabled: false`.

**Before:**

```typescript
// 1.x: /authorize, /token, /userinfo and /.well-known/jwks.json under the provider URL
auth: { mode: 'remote', provider: 'https://login.example.com/tenant', clientId: 'desk' }
```

**After:**

```typescript
// 2.0: the endpoints of https://login.example.com/tenant/.well-known/openid-configuration; startup fails without it
auth: { mode: 'remote', provider: 'https://login.example.com/tenant', clientId: 'desk' } // or providerConfig: { discoveryEnabled: false }
```

**Automatic fix:** no

## BC2-025: The authProviders vault requires VAULT_SECRET

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `authProvidersVault` encrypts the credentials it keeps in a shared store (an `authProvidersVault.storage` other than `'memory'`, or a Redis or SQLite `auth.tokenStorage`) with a key derived from `VAULT_SECRET`, else from `JWT_SECRET` (with a startup warning since 1.15), else from a random key of the process. So rotating the secret tokens are signed with made every stored credential unreadable. In 2.0 the key comes from `authProvidersVault.keys`, else `VAULT_SECRET` with the comma-separated `VAULT_SECRET_PREVIOUS`, and never from `JWT_SECRET`. A production server (`NODE_ENV=production`) whose vault keeps credentials in a shared store with neither refuses to start with `VaultSecretRequiredError` (`VAULT_SECRET_REQUIRED`), whose message names `VAULT_SECRET`, before it connects the store. Development and tests start with a random key of the process and a warning that names `VAULT_SECRET` (and, when `JWT_SECRET` is set, says to set `VAULT_SECRET` to its value), so their credentials do not survive a restart. Unchanged: a vault on a store of its own process (`storage: 'memory'`, `useSharedStorage: false`, or no Redis or SQLite `auth.tokenStorage`) needs no secret; connect links are still signed with a key derived for them alone from `VAULT_SECRET`, else `JWT_SECRET`, else a random key; the key derivation is the same, so a credential 1.x wrote under `JWT_SECRET` is read with `VAULT_SECRET` set to that value. To prepare, in 1.x already: set `VAULT_SECRET` to the value of `JWT_SECRET` on every instance. To move to a new secret later, deploy `VAULT_SECRET=<new>` with `VAULT_SECRET_PREVIOUS=<old>`, which reads what the old secret wrote and encrypts it again under the new one.

**Before:**

```typescript
// 1.x, NODE_ENV=production: JWT_SECRET set, VAULT_SECRET not set
@FrontMcp({ auth: { mode: 'local', tokenStorage: { redis: { host: 'redis' } } }, authProvidersVault: { providers } })
// starts; credentials in Redis are encrypted with a key derived from JWT_SECRET
// warn: authProvidersVault encrypts the credentials in auth.tokenStorage with a key derived from JWT_SECRET ...
```

**After:**

```typescript
// 2.0, NODE_ENV=production, the same server: it does not start
// VaultSecretRequiredError (VAULT_SECRET_REQUIRED): VAULT_SECRET is required in production: authProvidersVault
// keeps credentials in auth.tokenStorage, encrypted with a key derived from VAULT_SECRET (or authProvidersVault.keys) ...
// 2.0: set VAULT_SECRET to the value JWT_SECRET has, and every stored credential reads as before
VAULT_SECRET=<the value of JWT_SECRET>
// 2.0, later: a new secret, which reads what the old one wrote and encrypts it again
VAULT_SECRET=<new>  VAULT_SECRET_PREVIOUS=<the value of JWT_SECRET>
```

**Automatic fix:** no

## BC2-026: A production server sets auth explicitly

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

In 1.x a server with no `auth` serves in public mode: anyone who reaches it can call every tool, in production too (#1633). In 2.0 a production server (`NODE_ENV=production`) that serves HTTP and sets no `auth` refuses to start with `AuthModeRequiredError` (`AUTH_MODE_REQUIRED`), whose message names `auth` and the modes; on Workers and other deferred builds, requests are answered 500 `server_misconfigured` with that code until it is set. A `splitByApp` server starts when every app sets its own `auth`, and the error names the apps that set none. `auth: { mode: 'public' }` written in the config keeps an open server, as before. Unchanged: development and tests (any other `NODE_ENV`), and the entries that serve in process (`runStdio()`, `createDirect()`, `connect()`, the CLI, `runUnixSocket()`), which are not checked. To prepare: add `auth` to `@FrontMcp`, either `{ mode: 'public' }` to keep the server open or the mode that fits (`transparent` to verify your identity provider's tokens, `local` or `remote` for FrontMCP's own OAuth server, `static` for fixed keys). `frontmcp create` and the Nx generators write `auth: { mode: 'public' }`.

**Before:**

```typescript
// 1.x: no auth means public mode, in production too
@FrontMcp({ info, apps: [CrmApp] })
```

**After:**

```typescript
// 2.0: production refuses to start without auth (AUTH_MODE_REQUIRED); write the mode you mean
@FrontMcp({ info, apps: [CrmApp], auth: { mode: 'public' } })
// or require a token
@FrontMcp({ info, apps: [CrmApp], auth: { mode: 'transparent', provider: 'https://auth.example.com' } })
```

**Automatic fix:** no

## BC2-027: A production server has a server-wide rate limit by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a server without `throttle` has no server-wide limit: one caller can send any number of requests and run any number of tool calls at once (#1633). In 2.0 a production server (`NODE_ENV=production`) that serves HTTP gets `throttle: { enabled: true }` with two server-wide limits per caller unless it sets them: `global` allows 600 requests a minute and `globalConcurrency` 20 tool and agent calls at once, with no queue (`PRODUCTION_THROTTLE_DEFAULTS`). A request over the rate is answered HTTP 429 with `Retry-After` (`RATE_LIMIT_EXCEEDED`), a call over the concurrency is an `isError` result with `CONCURRENCY_LIMIT`. Both are keyed on the new partition `'caller'`: the signed-in user (with the tenant), else the client IP, so callers behind one proxy share a budget unless `FRONTMCP_TRUST_PROXY` lets the server read their own address. A `throttle` that sets `enabled: true` keeps its limits and gets the default `global` and `globalConcurrency` it leaves out; `throttle: { enabled: false }` turns every limit off, as before. The counts are kept in memory unless `throttle.storage` or `REDIS_URL` names a shared store, so each instance counts on its own. A production server on a Unix socket (`runUnixSocket()`, `FRONTMCP_DAEMON_SOCKET`, a daemon of the CLI) has the limits too: its callers have no address, so those without a user share one count. Unchanged: development and tests, the in-process entries (`runStdio()`, `createDirect()`, `connect()`, the CLI), per-tool `rateLimit` and `concurrency`, and the 1.x behaviour of an explicit `throttle`. To prepare: if a single caller of yours sends more than 600 requests a minute or 20 calls at once, set `throttle.global` and `throttle.globalConcurrency` to the limits you want, or `throttle: { enabled: false }`; behind a load balancer, set `FRONTMCP_TRUST_PROXY=1` (and `FRONTMCP_TRUSTED_PROXY_DEPTH`) so anonymous callers are told apart; with more than one instance, give `throttle.storage` a Redis store.

**Before:**

```typescript
// 1.x: no throttle means no server-wide limit
@FrontMcp({ info, apps: [CrmApp], auth })
```

**After:**

```typescript
// 2.0 in production, unless set: 600 requests a minute and 20 calls at once per caller
@FrontMcp({ info, apps: [CrmApp], auth })
// Your own limits, on a store every instance shares
@FrontMcp({
  info, apps: [CrmApp], auth,
  throttle: {
    enabled: true,
    storage: { type: 'redis', redis: { config: { host: 'redis', port: 6379 } } },
    global: { maxRequests: 3_000, windowMs: 60_000, partitionBy: 'caller' },
    globalConcurrency: { maxConcurrent: 50, partitionBy: 'caller' },
  },
})
// Or no limits, as in 1.x
@FrontMcp({ info, apps: [CrmApp], auth, throttle: { enabled: false } })
```

**Automatic fix:** no

## BC2-028: this.fetch refuses private, loopback and metadata addresses by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

In 1.x `this.fetch` (and `fetch()` on a tool, resource, prompt, agent or job context) sends a request to any URL, including one built from model input: `http://127.0.0.1`, a private network, or the cloud metadata address `169.254.169.254` (#1645, #1634). 1.15.x shipped no opt-in egress policy, so there was no warning to look for. In 2.0 `this.fetch` refuses, with `EgressDeniedError` (`EGRESS_DENIED`, masked in production), a loopback, private (RFC 1918, IPv6 unique local), carrier-grade NAT, link-local or cloud metadata destination, and the names `localhost`, `*.localhost` and the metadata service names. A name is checked after DNS: every address of its answer must be allowed. On Node.js the connection goes to the addresses that were checked, so a second DNS answer cannot redirect it (no rebinding window), and each redirect hop is checked the same way. The new `fetch.egress` option sets the rules: `allowPrivate: true` opens loopback, private and carrier-grade NAT addresses (never link-local or metadata), `allow` lists hosts (`billing.internal`, `*.svc.cluster.local`), IP addresses and CIDRs to reach whatever their address, and `deny` lists hosts and CIDRs to refuse, over `allow` and `allowPrivate`: a `deny` address or CIDR applies to the DNS answer of a host `allow` names too, so such a host is resolved while `deny` lists any address. Where Node.js sends `fetch` through a dispatcher of its own (a proxy set with `setGlobalDispatcher` or `NODE_USE_ENV_PROXY`), or a request passes its own `dispatcher`, each hop is checked before it is sent and the connection resolves the name again. On Cloudflare Workers and other edge runtimes there is no DNS step: the host rules and IP literals are checked, a name that resolves to a private address is not caught. In a browser only the first URL is checked. `fetch.egress.strict: true` (#1843) closes those gaps: a request whose connection cannot be pinned to the checked addresses (through such a dispatcher, with its own `dispatcher`, or on a runtime without DNS) is refused with `EGRESS_DENIED` before anything is sent, unless an `allow` entry names its host or it is an IP literal, which are checked without DNS. Without `strict` these requests behave as described above. Unchanged: public destinations, `forwardCallerTokenTo` and `forwardCustomHeadersTo`, the `origins` of `authProviders`, and requests made with the global `fetch` rather than `this.fetch`. To prepare: find each `this.fetch` that reaches a service on localhost, a private network or a cluster-internal name, and add the rule that names it: `fetch: { egress: { allow: ['orders.internal', '10.20.0.0/16'] } }`, or `allowPrivate: true` for a server that only calls internal services. Tests that call a local mock server through `this.fetch` need the same rule.

**Before:**

```typescript
// 1.x: a tool fetches any URL
await this.fetch('http://10.0.4.12/orders'); // sent
await this.fetch('http://169.254.169.254/latest'); // sent
```

**After:**

```typescript
// 2.0: refused unless fetch.egress allows it
await this.fetch('http://10.0.4.12/orders');       // EgressDeniedError: EGRESS_DENIED
await this.fetch('http://169.254.169.254/latest'); // EgressDeniedError: EGRESS_DENIED
// Allow the internal services the server needs
@FrontMcp({
  info, apps: [OrdersApp], auth,
  fetch: { egress: { allow: ['orders.internal', '10.0.4.0/24'], deny: ['10.0.4.250'] } },
})
// Or every loopback and private address (link-local and metadata stay refused)
@FrontMcp({ info, apps: [OrdersApp], auth, fetch: { egress: { allowPrivate: true } } })
// Behind a proxy, refuse what cannot be pinned instead of checking each hop
@FrontMcp({ info, apps: [OrdersApp], auth, fetch: { egress: { allow: ['orders.internal'], strict: true } } })
```

**Automatic fix:** no

## BC2-029: One error contract: the error class decides the answer

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

In 1.x the same failure reached a client with a different code depending on how it was raised and where (#1704). In 2.0 one function, `toMcpAnswer(error, { method, protocolVersion, stage })`, answers every error, and the error's class decides the answer, whether it is thrown or passed to `this.fail()`. A plain `Error` (any error that is not FrontMCP's) from a tool's, resource's or prompt's own code is `TOOL_EXECUTION_ERROR`, `RESOURCE_READ_ERROR` or `PROMPT_EXECUTION_FAILED` in both cases: `this.fail(new Error())` was `SERVER_ERROR`. A plain error from a hook or framework stage stays `SERVER_ERROR`, a protocol `McpError` or `ProtocolError` a hook or a dependency throws included: only the JSON-RPC errors FrontMCP itself builds keep their message and data. Every FrontMCP error keeps its own code: a guard error thrown in a tool (`CONCURRENCY_LIMIT`, `EXECUTION_TIMEOUT`, `QUEUE_TIMEOUT`, `IP_BLOCKED`) was `TOOL_EXECUTION_ERROR`, and an `InternalMcpError` subclass thrown in a tool keeps its code, masked. `this.fail('message')` and `new ToolError(message, { code, data, remedy })` are new and public: the client reads the message in production too (`TOOL_ERROR`, or `RESOURCE_ERROR` / `PROMPT_ERROR` from a resource or prompt). A plain `Error`'s message stays masked in production; outside production the message is shown with a line saying so and naming `ToolError`. A FrontMCP error is recognised by `Symbol.for('frontmcp.error')` and its string `code`, so an error from another copy of the SDK answers the same, and `isClientFacingError()` is true for every FrontMCP error. The JSON-RPC code is the class's `toJsonRpcError()` code, else its `mcpErrorCode`, else its status's: a 429, 408, 409 or 503 is `-32603`, no longer `-32602` "Invalid params" (a rate limit carries `data.retryAfterMs`). Wrong declared codes are fixed: `RemoteToolNotFoundError` and `RemotePromptNotFoundError` declare `-32602`, `RemoteResourceNotFoundError` answers `-32002` on 2025-era sessions as `ResourceNotFoundError` does, and `QuestionNotFoundError`, `SignInLockedError` and `DashboardDisabledError` take their code from their status. An `isError` result's `_meta` and a JSON-RPC error's `data` carry the same fields: `code`, `errorId`, `timestamp`, `remedy` when set, the class's `publicData()` (an explicit allow-list), and `stack` outside production only; `data.status` is gone (`FEATURE_OFF`, `LAZY_APP_LOAD_FAILED`, `STALE_TOOL_LIST`), and `data.code`, `data.errorId` reach a 2026-07-28 client too. The list methods (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`), `completion/complete`, `tasks/*`, `skills/*`, `events/*`, `resources/subscribe`, `logging/setLevel` and `initialize` answer the same way: on a 2025-era session an error there was `-32603` with the error's own message and no `data`, also in production; it is now the class's code (an invalid cursor `-32602`), masked in production, with `data.code` and `data.errorId`. A prompt or resource the caller's `authorities` refuse completes nothing in `completion/complete`, on every revision, as a hidden one does, so the answer names no policy, values or scopes; 1.x refused it with an error naming the entry and the reason. A request a method's schema refuses with at least one issue is `-32602` `Invalid params: <path>: <problem>`, no longer `-32603` with the raw validation issues; on 2026-07-28 it carries `data.code: INVALID_REQUEST_PARAMS`, `data.errorId` and `data.issues`, while on a 2025-era session it has no `data`, and a malformed `tools/call` there keeps the MCP SDK's own answer, `-32602` `Invalid tools/call request: <the validation issues>`, as in 1.x (BC2-030). The task runner stores exactly the answer an inline call gets, so a `MissingClientCapabilityError` inside a task is `-32021`, not `-32602`. Each answered error is logged once, with the `errorId` the client sees. The plugins follow it: `@frontmcp/plugin-approval`'s `ApprovalRequiredError` carries the approval in `_meta.approval` (`{ tool, state, options? }`, its `publicData()`; never `options` with `state: 'denied'`), and the approval errors answer `-32003` (403) or `-32602` (400) outside `tools/call`, no longer `-32600`, with `data` from `publicData()` (no `type` or `toolId`), while `@frontmcp/plugin-codecall`'s `SelfReferenceError`, `ToolAccessDeniedError` and `ToolNotFoundError` are FrontMCP errors (`SELF_REFERENCE`, `ACCESS_DENIED`, `TOOL_NOT_FOUND`), no longer plain errors masked as `TOOL_EXECUTION_ERROR`. To change: a client that reads `SERVER_ERROR` for a tool's failure reads `TOOL_EXECUTION_ERROR`; a client that reads `-32602` for a rate limit or timeout reads `-32603` and `data.code`; a server that meant a message for the model in `this.fail(new Error('...'))` or `throw new Error('...')` passes the message as a string (`this.fail('...')`) or throws a `ToolError`; a custom error class lists the fields a client may read in `publicData()` instead of `toJsonRpcError().data`, and declares `outcome: 'protocol'` only for an error the spec answers as a JSON-RPC error.

**Before:**

```typescript
// 1.x: a tool's this.fail(new Error('orders db refused the connection')), in production
{ "isError": true, "content": [{ "type": "text", "text": "Internal FrontMCP error. Please contact support with error ID: err_1f2e" }],
  "_meta": { "errorId": "err_1f2e", "code": "SERVER_ERROR", "timestamp": "2026-12-04T10:00:00.000Z" } }
// 1.x: a tool's throw new ConcurrencyLimitError('deploy', 1)
{ "isError": true, "_meta": { "code": "TOOL_EXECUTION_ERROR" } }
// 1.x: resources/read failing with this.fail(new RateLimitError(3))
{ "code": -32602, "message": "Rate limit exceeded. Retry after 3 seconds", "data": { "code": "RATE_LIMIT_EXCEEDED", "errorId": "err_9a" } }
```

**After:**

```typescript
// 2.0: thrown or passed to this.fail(), the same answer
{ "isError": true, "content": [{ "type": "text", "text": "Internal FrontMCP error. Please contact support with error ID: err_1f2e" }],
  "_meta": { "code": "TOOL_EXECUTION_ERROR", "errorId": "err_1f2e", "timestamp": "2026-12-04T10:00:00.000Z" } }
// 2.0: this.fail('City "Pariss" not found; did you mean Paris?')
{ "isError": true, "content": [{ "type": "text", "text": "City \"Pariss\" not found; did you mean Paris?" }],
  "_meta": { "code": "TOOL_ERROR", "errorId": "err_77", "timestamp": "2026-12-04T10:00:00.000Z" } }
// 2.0: a tool's throw new ConcurrencyLimitError('deploy', 1)
{ "isError": true, "_meta": { "code": "CONCURRENCY_LIMIT", "maxConcurrent": 1, "errorId": "err_5c", "timestamp": "..." } }
// 2.0: resources/read failing with this.fail(new RateLimitError(3))
{ "code": -32603, "message": "Rate limit exceeded. Retry after 3 seconds",
  "data": { "code": "RATE_LIMIT_EXCEEDED", "errorId": "err_9a", "timestamp": "...", "retryAfterMs": 3000 } }
```

**What each error class answers in 2.0.** `tools/call` answers a class whose `outcome` is `'result'` with an `isError` result (`_meta.code`); every other method, and a `'protocol'` class in `tools/call`, with a JSON-RPC error (`data.code`). Both carry `code`, `errorId`, `timestamp`, `remedy` when set, the class's public fields, and `stack` outside production only (never on an HTTP refusal).

| Class or case                                                                                                                                      | `tools/call`                         | JSON-RPC code (elsewhere, or a protocol error)                                       | `code`                                                                     | HTTP                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ----------------------- |
| Plain `Error` from an entry's own code, thrown or `this.fail()`                                                                                    | result, masked in production         | `-32603`                                                                             | `TOOL_EXECUTION_ERROR` / `RESOURCE_READ_ERROR` / `PROMPT_EXECUTION_FAILED` | 200                     |
| Plain `Error` from a hook or framework stage                                                                                                       | result, masked                       | `-32603`                                                                             | `SERVER_ERROR`                                                             | 200                     |
| `this.fail('message')`, `ToolError`                                                                                                                | result, public                       | `-32603`                                                                             | `TOOL_ERROR` / `RESOURCE_ERROR` / `PROMPT_ERROR`, or its own               | 200                     |
| Guard errors (`CONCURRENCY_LIMIT`, `QUEUE_TIMEOUT`, `EXECUTION_TIMEOUT`, IP)                                                                       | result                               | `-32603`; IP `-32003`                                                                | the guard's                                                                | 200                     |
| `RateLimitError`, `QuotaExceededError`, `TaskConcurrencyLimitError`                                                                                | result                               | `-32603`, `data.retryAfterMs` for a rate limit                                       | own (`TASK_CONCURRENCY_LIMIT`)                                             | 200                     |
| `InvalidInputError` (arguments)                                                                                                                    | result                               | `-32602`                                                                             | `INVALID_INPUT`                                                            | 200                     |
| `InvalidOutputError`                                                                                                                               | result, masked                       | `-32603`                                                                             | `INVALID_OUTPUT`                                                           | 200                     |
| Authorization refusals (`AUTHORITY_DENIED`, `TOOL_NOT_CONSENTED`, `FEATURE_OFF`, `PUBLIC_ACCESS_DENIED`, `ENTRY_UNAVAILABLE` outside `tools/call`) | result                               | `-32003`                                                                             | own                                                                        | 200                     |
| `ToolNotFoundError`: an unknown tool, or one hidden from the caller (BC2-030)                                                                      | protocol                             | `-32602`                                                                             | `TOOL_NOT_FOUND`                                                           | 200                     |
| A tool the session's list named and that is gone (BC2-030)                                                                                         | result                               | `-32602`                                                                             | `STALE_TOOL_LIST`                                                          | 200                     |
| A malformed request                                                                                                                                | protocol                             | `-32602`                                                                             | `INVALID_REQUEST_PARAMS` on 2026-07-28; no `data` on a 2025-era session    | 200                     |
| `ToolCredentialsRequiredError`, `AuthorizationRequiredError` (BC2-031)                                                                             | result, or URL elicitation           | `-32042` (2025-11-25, URL elicitation), `input_required` (2026-07-28), else `-32003` | own                                                                        | 200                     |
| `CalledToolError` (BC2-033)                                                                                                                        | result                               | `-32603`                                                                             | `CALLED_TOOL_FAILED`, `innerCode`, `innerTool`                             | 200                     |
| `MissingClientCapabilityError`, a task-only tool without the tasks extension (2026-07-28)                                                          | protocol                             | `-32021`, `data.requiredCapabilities`                                                | `MISSING_REQUIRED_CLIENT_CAPABILITY`                                       | 400                     |
| `TaskAugmentationRequiredError`, `TaskAugmentationNotSupportedError` (2025-11-25)                                                                  | protocol                             | `-32601`                                                                             | own                                                                        | 200                     |
| `InputRequiredSignal`                                                                                                                              | `input_required` result (2026-07-28) | —                                                                                    | —                                                                          | 200                     |
| `ResourceNotFoundError`, `RemoteResourceNotFoundError`                                                                                             | —                                    | `-32002` (2025-era), `-32602` (2026-07-28)                                           | own                                                                        | 200                     |
| `PromptNotFoundError`, `RemotePromptNotFoundError`, `TaskNotFoundError`                                                                            | —                                    | `-32602`                                                                             | own                                                                        | 200                     |
| `PayloadTooLargeError`                                                                                                                             | protocol                             | `-32600`                                                                             | `PAYLOAD_TOO_LARGE`                                                        | 413                     |
| `UnauthorizedError`                                                                                                                                | protocol                             | `-32001`                                                                             | `UNAUTHORIZED`                                                             | 401, `WWW-Authenticate` |
| Session not found, no session id, 415 (BC2-032, BC2-034, BC2-020)                                                                                  | —                                    | `-32600`                                                                             | `SESSION_NOT_FOUND`, `SESSION_NOT_INITIALIZED`, `UNSUPPORTED_MEDIA_TYPE`   | 404, 400, 415           |
| Global rate limit (BC2-032)                                                                                                                        | —                                    | `-32603`, `data.retryAfterMs`                                                        | `RATE_LIMIT_EXCEEDED`                                                      | 429, `Retry-After`      |
| Job and workflow errors (BC2-035)                                                                                                                  | result                               | `-32602` / `-32603` by status                                                        | `JOBS_DISABLED`, `JOB_RUN_NOT_FOUND`, `JOB_ALREADY_EXISTS`                 | 200                     |
| OpenAPI upstream failure (BC2-036)                                                                                                                 | result                               | —                                                                                    | `OPENAPI_UPSTREAM_ERROR`, `status`                                         | 200                     |
| `ApprovalRequiredError`                                                                                                                            | result, `_meta.approval`             | `-32003`                                                                             | `APPROVAL_REQUIRED`                                                        | 200                     |
| Events errors                                                                                                                                      | —                                    | the events protocol's codes                                                          | own                                                                        | 200                     |

Nothing is sent in `-32020..-32099` that the MCP specification does not define.

**Automatic fix:** no

## BC2-030: An unknown tool is answered with -32602

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

The MCP spec lists an unknown tool and a malformed `tools/call` as protocol errors (`-32602`), and argument validation as a tool execution error (#1704). In 1.x FrontMCP answered an unknown tool with an `isError` result (`_meta.code: TOOL_NOT_FOUND`). In 2.0 a client's `tools/call` to an unknown tool, or to a tool hidden from it, is a JSON-RPC `-32602` error with `data.code: TOOL_NOT_FOUND` and `data.tool`, answered before any flow or app hook runs; `DirectMcpServer.callTool()` rejects with the same error, also before any hook. A hidden tool gets exactly the same answer, so its existence doesn't leak: an `internal` tool, a tool `availableWhen` keeps from this environment or surface (in 1.x `ENTRY_UNAVAILABLE` with the axes it missed; an in-process `this.callTool()` still gets that), a tool for the MCP Apps page only on a client that renders no page, any tool in skills-only mode (the call's own request's mode: a `DirectMcpServer.callTool()` or `connect()` client call made while a skills-only request runs is its own request, not in that mode), and a tool whose `authorities` leave it out of the caller's list when the call's arguments don't change that and `authorities.scopeMapping` names no scope that would grant it (a refusal the caller can act on keeps `AUTHORITY_DENIED` with `requiredScopes`). A malformed `tools/call` was already `-32602`, refused before any flow: on 2026-07-28 it now carries `data.code: INVALID_REQUEST_PARAMS`, `data.errorId` and `data.issues` (`Invalid params: <path>: <problem>`), while on a 2025-era session the MCP SDK's own check still answers it, `Invalid tools/call request: <the validation issues>`, with no `data`; arguments that fail the tool's input schema stay an `isError` result (`INVALID_INPUT`). A tool the session's list named and that is gone since (removed, hidden or turned off) is still `STALE_TOOL_LIST`, an `isError` result whose remedy is to list the tools again, so the model can recover; a name the list never showed is now unknown, not stale. FrontMCP remembers what each session was listed by the hash of its list, one copy of each distinct list, on the process that listed it, with the last 8 lists each session was given there. For a session this process has listed, only its own lists count: a gone or hidden name its latest list omits gets `TOOL_NOT_FOUND` when the call names a list hash the session was not given there (another session's, or one this process does not know). For a session this process has no list for (it listed on another process, its lists were evicted, a 2026-07-28 or stateless request), a call naming a list hash this process does not know gets `STALE_TOOL_LIST` for any name. On protocol 2026-07-28, a tool with `taskSupport: 'required'` called without the tasks extension is answered `-32021` with HTTP 400 and `data.requiredCapabilities`, as the spec requires (1.x: `-32602`, HTTP 200), and a hidden task tool is answered as unknown. Because the refusal comes before any flow, plugins that hook `tools:call-tool` (the call recorder included) no longer see a call to an unknown tool. To change: a client that read `result.isError` and `_meta.code === 'TOOL_NOT_FOUND'` catches the JSON-RPC error and reads `error.code === -32602` and `error.data.code`; FrontMCP's `connect()` client and `DirectMcpServer.callTool()` reject with that error (`McpError`), `@frontmcp/testing`'s `toBeError('TOOL_NOT_FOUND')` matches it, and the Direct client's job and workflow listings still answer empty on a server without jobs.

**Before:**

```typescript
// 1.x: tools/call of an unknown or internal tool
{ "jsonrpc": "2.0", "id": 7, "result": { "isError": true,
  "content": [{ "type": "text", "text": "Tool \"purge_cache\" not found" }],
  "_meta": { "errorId": "err_41", "code": "TOOL_NOT_FOUND", "timestamp": "..." } } }
// 1.x (2026-07-28): a taskSupport: 'required' tool without the tasks extension, HTTP 200
{ "jsonrpc": "2.0", "id": 8, "error": { "code": -32602, "message": "Tool \"nightly_report\" runs as a task; declare the io.modelcontextprotocol/tasks extension in clientCapabilities" } }
```

**After:**

```typescript
// 2.0: the same for an unknown tool and any tool hidden from the caller, before any hook runs
{ "jsonrpc": "2.0", "id": 7, "error": { "code": -32602, "message": "Tool \"purge_cache\" not found",
  "data": { "code": "TOOL_NOT_FOUND", "tool": "purge_cache", "errorId": "err_41", "timestamp": "..." } } }
// 2.0: a tool the session was listed and that is gone since: still an isError result
{ "jsonrpc": "2.0", "id": 9, "result": { "isError": true,
  "content": [{ "type": "text", "text": "Tool \"review_list\" is not in the current tool list; this session's tool list is out of date\nTo fix: Call tools/list again, then call a tool from the new list." }],
  "_meta": { "code": "STALE_TOOL_LIST", "tool": "review_list", "remedy": { "say": "Call tools/list again, then call a tool from the new list." }, "errorId": "err_42", "timestamp": "..." } } }
// 2.0 (2026-07-28): HTTP 400
{ "jsonrpc": "2.0", "id": 8, "error": { "code": -32021, "message": "Tool \"nightly_report\" runs as a task; declare the io.modelcontextprotocol/tasks extension in clientCapabilities",
  "data": { "code": "MISSING_REQUIRED_CLIENT_CAPABILITY", "requiredCapabilities": { "extensions": { "io.modelcontextprotocol/tasks": {} } } } } }
```

**Automatic fix:** no

## BC2-031: Credentials and authorization the user must give use URL elicitation or an isError result

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a tool whose `authProviders` credential was missing (`ToolCredentialsRequiredError`) answered a JSON-RPC `-32001` error with the connect link in `data` (both `authUrl` and `auth_url`), or an `isError` result without that data when passed to `this.fail()`, and a client that declared URL-mode elicitation was asked in band before it; `AuthorizationRequiredError` (progressive app authorization) was an `isError` result with snake_case `_meta` (`authorization_required`, `auth_url`, `required_scopes`, `session_mode`, `supports_incremental`, `elicit_id`, `pending_auth_id`). Most clients swallow JSON-RPC errors, so the user never saw the link (#1704). In 2.0 both are errors the user must act on, and the answer reaches the user, thrown or passed to `this.fail()` alike. A client that declared URL-mode elicitation (`capabilities.elicitation.url`; on 2026-07-28 in the request's `clientCapabilities`) is asked to open the page the spec's way: on a 2025-11-25 session a JSON-RPC `-32042` (URLElicitationRequiredError) whose `data.elicitations` lists one URL-mode elicitation per page (`mode: 'url'`, `elicitationId`, `url`, `message`), after which the client retries the call; on 2026-07-28, in `tools/call`, `resources/read` and `prompts/get` (another method answers the class error, `-32003`), an `input_required` result whose input request (`connect-<provider>`, `authorize-<app>`) is a URL-mode `elicitation/create`, and a retry that already carries the client's answer while the credential is still missing gets the result below instead of a second question (`-32042` is never sent on 2026-07-28). Any other client gets an `isError` result whose text tells the model what to ask the user (`Connect github to use deploy_app: <authUrl>`; `Authorize slack to use send_message: <authUrl>`; a sign-in sentence with no link for a caller that isn't signed in or a stateless session), with one camelCase `_meta`: `{ code, tool, providers, authUrl?, signInRequired? }` for `TOOL_CREDENTIALS_REQUIRED` and `{ code, tool, app, authUrl?, requiredScopes?, signInRequired? }` for `AUTHORIZATION_REQUIRED`, plus `errorId` and `timestamp`. In `local` and `remote` mode the connect link opens only in a browser signed in to the server as the link's user (BC2-070), so it may pass through the model; in `transparent` mode it is bound to no browser, so its page asks for a confirmation code there, unless `authProvidersVault.confirmationCode` is `false` (BC2-228). The error's own `message`, which reaches logs, spans and request logs, never holds it. A page that isn't a complete absolute `http(s)` URL with a host (a path-only `authUrl`, or `https://`) or a caller who has to sign in is never asked by URL elicitation, nor is any client of a server without `elicitation: { enabled: true }`. Outside `tools/call` (a resource or prompt that raises one) a URL-mode client is asked the same way, and any other gets JSON-RPC `-32003` with the same `data`. A task stores the `isError` result: a stored outcome can't ask the client. The credential gate no longer sends an in-band `elicitation/create` on 2025-era sessions; `elicitation: { enabled: true }` now decides only whether a URL-mode client is asked as above, on both revisions, or gets the `isError` result. Removed from `AuthorizationRequiredError`: `toMcpError()`'s own shape, `toAuthorizationRequiredData()`, `toElicitResponse()`, `getUserFacingMessage()`, `authorizationRequiredDataSchema`, `elicitResponseSchema`; `authorizationRequiredMetaSchema` describes the new `_meta`. Removed from `ToolCredentialsRequiredError`: `toJsonRpcError()` and `outcome: 'protocol'`; it gains `authUrls` (one page per provider). To change: a client that reads `-32001` and `data.authUrl` for a missing credential reads the `isError` result's `_meta.authUrl` (and `_meta.code: TOOL_CREDENTIALS_REQUIRED`), or declares URL-mode elicitation and handles `-32042` / the `input_required` URL elicitation; a client that reads `_meta.auth_url`, `authorization_required`, `required_scopes`, `session_mode` or `supports_incremental` reads `authUrl`, `code: AUTHORIZATION_REQUIRED`, `requiredScopes` and `signInRequired`; a test that pinned the old message text reads the new one.

**Before:**

```typescript
// 1.x: a tool whose authProviders credential (github) is missing, thrown by the gate
{ "code": -32001,
  "message": "Tool \"deploy_app\" requires credentials for github which are not connected for this session. Connect github to continue: open the link in this error's data (authUrl).",
  "data": { "tool": "deploy_app", "providers": ["github"],
            "authUrl": "https://server/oauth/connect?token=...", "auth_url": "https://server/oauth/connect?token=..." } }
// 1.x: the same error passed to this.fail(): an isError result without the link
{ "isError": true, "content": [{ "type": "text", "text": "Tool \"deploy_app\" requires credentials for github ..." }],
  "_meta": { "code": "TOOL_CREDENTIALS_REQUIRED", "errorId": "err_41", "timestamp": "..." } }
// 1.x: AuthorizationRequiredError (progressive app authorization)
{ "isError": true,
  "content": [{ "type": "text", "text": "Authorization required for slack. Please authorize to use send_message.\n\nTo authorize, click: https://server/oauth/authorize?ticket=..." }],
  "_meta": { "errorId": "err_42", "code": "AUTHORIZATION_REQUIRED", "timestamp": "...", "authorization_required": true,
             "app": "slack", "tool": "send_message", "auth_url": "https://server/oauth/authorize?ticket=...",
             "session_mode": "stateful", "supports_incremental": true } }
```

**After:**

```typescript
// 2.0: a client without URL-mode elicitation, thrown by the gate or passed to this.fail()
{ "isError": true,
  "content": [{ "type": "text", "text": "Connect github to use deploy_app: https://server/oauth/connect?token=..." }],
  "_meta": { "code": "TOOL_CREDENTIALS_REQUIRED", "tool": "deploy_app", "providers": ["github"],
             "authUrl": "https://server/oauth/connect?token=...", "errorId": "err_41", "timestamp": "..." } }
// 2.0: a 2025-11-25 client that declared capabilities.elicitation.url
{ "code": -32042, "message": "Connect github to use deploy_app: https://server/oauth/connect?token=...",
  "data": { "code": "TOOL_CREDENTIALS_REQUIRED", "tool": "deploy_app", "providers": ["github"],
            "authUrl": "https://server/oauth/connect?token=...", "errorId": "err_41", "timestamp": "...",
            "elicitations": [{ "mode": "url", "elicitationId": "elicit-8c1f...", "url": "https://server/oauth/connect?token=...",
                               "message": "Connect github to continue: tool \"deploy_app\" needs it." }] } }
// 2.0: a 2026-07-28 request that declared elicitation.url in its clientCapabilities
{ "resultType": "input_required", "requestState": "...",
  "inputRequests": { "connect-github": { "method": "elicitation/create",
    "params": { "mode": "url", "url": "https://server/oauth/connect?token=...", "elicitationId": "elicit-...",
                "message": "Connect github to continue: tool \"deploy_app\" needs it.", "requestedSchema": { "type": "object", "properties": {} } } } } }
// 2.0: AuthorizationRequiredError, a client without URL-mode elicitation
{ "isError": true,
  "content": [{ "type": "text", "text": "Authorize slack to use send_message: https://server/oauth/authorize?ticket=..." }],
  "_meta": { "code": "AUTHORIZATION_REQUIRED", "app": "slack", "tool": "send_message",
             "authUrl": "https://server/oauth/authorize?ticket=...", "requiredScopes": ["chat:write"], "errorId": "err_42", "timestamp": "..." } }
// 2.0: a resource or prompt that raises either, without URL-mode elicitation
{ "code": -32003, "message": "Connect github to use reports://q4: https://server/oauth/connect?token=...",
  "data": { "code": "TOOL_CREDENTIALS_REQUIRED", "tool": "reports://q4", "providers": ["github"], "authUrl": "...", "errorId": "...", "timestamp": "..." } }
```

**Automatic fix:** no

## BC2-032: -32029 is removed, and a session not found answers -32600

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

The MCP endpoint answers its refusals with standard JSON-RPC codes only, and `data.code` is the field to read (#1704). The global rate limit (`throttle.global`) answered `-32029` with no `data`; it is HTTP 429 with `Retry-After` and `-32603`, `data.code: RATE_LIMIT_EXCEEDED` and `data.retryAfterMs`. `-32029` falls in the range MCP 2026-07-28 reserves, and nothing in `-32020..-32099` is sent unless the spec defines it. A session the server does not hold (unknown, ended, expired, or another caller's, including a Durable Object's persistent session) answered `-32001` (which FrontMCP also uses for unauthorized), or `-32000` when it was never initialized; it is `-32600` with `data.code: SESSION_NOT_FOUND`, still HTTP 404 so MCP clients start a new session. An IP that `throttle.ipFilter` rejects answered `-32001`; it is `-32003` (forbidden) with `data.code: IP_REJECTED`. `-32001` and `-32003` stay for unauthorized and forbidden. Inside `tools/call`, a rate limit is still an `isError` result with `_meta.code: RATE_LIMIT_EXCEEDED` (BC2-029). To change: a client that matched `-32029` matches HTTP 429 or `data.code: RATE_LIMIT_EXCEEDED` and waits `Retry-After` (or `data.retryAfterMs`); a client that re-initialized on `-32001` re-initializes on HTTP 404 (as the MCP SDKs do) or `data.code: SESSION_NOT_FOUND`; a client that read `-32001` as an IP refusal reads `-32003` and `data.code: IP_REJECTED`.

**Before:**

```typescript
// 1.x: throttle.global exceeded — HTTP 429, Retry-After: 30
{ "jsonrpc": "2.0", "id": 4, "error": { "code": -32029, "message": "Rate limit exceeded. Retry after 30 seconds" } }
// 1.x: a session the server does not hold — HTTP 404
{ "jsonrpc": "2.0", "id": 5, "error": { "code": -32001, "message": "Session not found" } }
// 1.x: an IP throttle.ipFilter rejects — HTTP 403
{ "jsonrpc": "2.0", "id": 6, "error": { "code": -32001, "message": "Forbidden: client IP rejected by ipFilter" } }
```

**After:**

```typescript
// 2.0: throttle.global exceeded — HTTP 429, Retry-After: 30
{ "jsonrpc": "2.0", "id": 4,
  "error": { "code": -32603, "message": "Rate limit exceeded. Retry after 30 seconds",
             "data": { "code": "RATE_LIMIT_EXCEEDED", "retryAfterMs": 30000, "errorId": "err_41", "timestamp": "..." } } }
// 2.0: a session the server does not hold — HTTP 404
{ "jsonrpc": "2.0", "id": 5,
  "error": { "code": -32600, "message": "Session not found",
             "data": { "code": "SESSION_NOT_FOUND", "errorId": "err_42", "timestamp": "..." } } }
// 2.0: an IP throttle.ipFilter rejects — HTTP 403
{ "jsonrpc": "2.0", "id": 6,
  "error": { "code": -32003, "message": "Forbidden: client IP rejected by ipFilter",
             "data": { "code": "IP_REJECTED", "errorId": "err_43", "timestamp": "..." } } }
```

**Automatic fix:** no

## BC2-033: this.callTool() rejects with CalledToolError

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a failed `this.callTool()` rejected with what the called tool failed with: after its `this.fail(error)` a `FlowControl` whose message was the error's, with the error (and its `code`) on `originalError`; otherwise the error itself. Uncaught, the caller then answered the called tool's error as its own, so an inner `INVALID_INPUT` read as if the caller's own arguments were wrong (#1704). In 2.0 it rejects with `CalledToolError` (`CALLED_TOOL_FAILED`): `cause` is the called tool's error (a plain `Error` it threw arrives as the `ToolExecutionError` that wraps it), `innerCode` its code (`NO_TICKET`, `INVALID_INPUT`, `TOOL_NOT_FOUND`, `TOOL_EXECUTION_ERROR`, ...) and `innerTool` the name called. Its message names the called tool and, when that error is public, why (`Tool "get-ticket" failed: There's no ticket T-9.`); when it is internal the message is masked in production (`Tool "get-ticket" failed. Please contact support with error ID: ...`), as it would be had a client called that tool. Uncaught, the caller's result is an `isError` result with `_meta.code: CALLED_TOOL_FAILED`, `innerCode` and `innerTool` (`-32603` with the same `data` outside `tools/call`). Each level of nested calls wraps the one below it. A signal the client or the user must handle passes through unwrapped, at any depth and through CodeCall: input required (`INPUT_REQUIRED`, answered `input_required` on 2026-07-28), credentials or authorization required (`TOOL_CREDENTIALS_REQUIRED`, `AUTHORIZATION_REQUIRED`), a missing client capability (`MISSING_REQUIRED_CLIENT_CAPABILITY`, `-32021`), task augmentation (`TASK_AUGMENTATION_REQUIRED`, `TASK_AUGMENTATION_NOT_SUPPORTED`) and the elicitation fallback (`ELICITATION_FALLBACK`); `passesThroughCallTool(error)` says which, by brand and code (`CALL_TOOL_PASS_THROUGH_CODES`). A CodeCall script that calls a tool failing with such a signal stops there, whatever it catches: no later call reaches its tool, also one already waiting in its call flow, and such a call takes nothing from a budget. `codecall.execute` (or `codecall.resume`) answers the signal; with run records on, the run is first kept `paused` at the stopped call, a resumed run too, and the client's retry continues it without running the calls that completed again: on 2026-07-28 through the `requestState` of its `input_required` result, on 2025-11-25 as the same request from the same owner, or with `codecall.resume`. A run that cannot pause lets the signal out only when running the script again repeats no call with effects, and otherwise ends `tool_error`, saying to call the tool on its own with `codecall.invoke`. An `isError` result the called tool answers (a remote tool's, one a hook reshaped) still resolves `this.callTool()`, unchanged. A job's retry reads the error of the innermost tool that failed, through every level of nested calls: a public one is not retried, an internal one is. To change: a `catch` around `this.callTool()` that read `error.originalError` or `error.code` reads `error.cause` and `error.innerCode` (`error instanceof CalledToolError`); one that rethrew `FlowControl` rethrows when `passesThroughCallTool(error)`; a client or test that read the inner code from the caller's result reads `_meta.innerCode`. A tool that should answer the called tool's error as its own catches the `CalledToolError` and rethrows `error.cause`.

**Before:**

```typescript
// 1.x: summarize-ticket calls get-ticket, which calls this.fail(new PublicMcpError("There's no ticket T-9.", 'NO_TICKET', 404))
try {
  await this.callTool('get-ticket', { id: 'T-9' });
} catch (error) {
  error instanceof FlowControl;  // true
  error.message;                 // "There's no ticket T-9."
  error.originalError.code;      // 'NO_TICKET'
}
// 1.x: uncaught, the caller answers get-ticket's error as its own
{ "isError": true, "content": [{ "type": "text", "text": "There's no ticket T-9." }],
  "_meta": { "code": "NO_TICKET", "errorId": "err_41", "timestamp": "2026-12-04T10:00:00.000Z" } }
// 1.x: get-ticket called with { id: 7 }: reads as if the caller's own arguments were wrong
{ "isError": true, "_meta": { "code": "INVALID_INPUT" } }
```

**After:**

```typescript
// 2.0: the same call
try {
  await this.callTool('get-ticket', { id: 'T-9' });
} catch (error) {
  if (passesThroughCallTool(error)) throw error;  // input required, credentials, -32021, ...: the client handles it
  error instanceof CalledToolError;  // true
  error.code;                        // 'CALLED_TOOL_FAILED'
  error.message;                     // 'Tool "get-ticket" failed: There\'s no ticket T-9.'
  error.innerCode;                   // 'NO_TICKET'
  error.innerTool;                   // 'get-ticket'
  error.cause;                       // the PublicMcpError get-ticket failed with
}
// 2.0: uncaught, the caller's result names get-ticket and why
{ "isError": true, "content": [{ "type": "text", "text": "Tool \"get-ticket\" failed: There's no ticket T-9." }],
  "_meta": { "innerCode": "NO_TICKET", "innerTool": "get-ticket", "code": "CALLED_TOOL_FAILED",
             "errorId": "err_41", "timestamp": "2026-12-04T10:00:00.000Z" } }
// 2.0: get-ticket throws new Error('orders db refused the connection'), in production
{ "isError": true, "content": [{ "type": "text", "text": "Tool \"get-ticket\" failed. Please contact support with error ID: err_42" }],
  "_meta": { "innerCode": "TOOL_EXECUTION_ERROR", "innerTool": "get-ticket", "code": "CALLED_TOOL_FAILED", "errorId": "err_42", "timestamp": "..." } }
// 2.0: an elicitation two this.callTool() calls deep, on 2026-07-28: unchanged, the client answers it
{ "resultType": "input_required", "inputRequests": { "...": { "method": "elicitation/create" } }, "requestState": "..." }
```

**Automatic fix:** no

## BC2-034: HTTP refusals on the MCP endpoint are JSON-RPC errors

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Every refusal on the MCP endpoint (`<entryPath>`, `/sse`, `/message`, and the Worker and Durable Object handlers) is a JSON-RPC error envelope built by the error contract, `toMcpAnswer` (#1704): `{ jsonrpc: '2.0', id, error: { code, message, data: { code, errorId, timestamp, ... } } }`, at the refusal's HTTP status. `id` is the request's id when its body parsed, else `null`. An internal error is masked in production and logged once with the `errorId` the client sees. A 401 carries its `WWW-Authenticate` challenge, as the MCP auth spec requires (a bare-token static server with a custom header and no scheme still has none to send). In 1.x a `PublicMcpError` thrown out of the request answered `{ "error": message }`; any other error, a failed or aborted flow, a `DELETE` of another caller's or an ended session, and a session `GET` stream not found answered `text/plain` (`Internal Server Error`, `Session not found`); a 401 or 403 answered `{ "error": "Unauthorized" }` / `{ "error": "Forbidden" }`; a body that is not JSON (415), an unreachable session owner (503) and an unconfirmed `DELETE` (503) answered `-32000`; a session stuck in an initialized state and a request without a method answered `-32000` with a generated id; and `GET` / `DELETE` under 2026-07-28 answered `text/plain` 405. Now: 401 `-32001` `UNAUTHORIZED`; 403 `-32003` `INSUFFICIENT_SCOPE`; 415 `-32600` `UNSUPPORTED_MEDIA_TYPE`; 405 `-32600` `METHOD_NOT_ALLOWED` (with `Allow`); a request without a method `-32600` `INVALID_REQUEST`; a stuck session `-32600` `SESSION_REINITIALIZE_FAILED`; 503 `-32603` with `SESSION_OWNER_UNREACHABLE`, `GUARD_STORAGE_UNAVAILABLE` or `SESSION_END_UNCONFIRMED` and `data.retryAfterMs` next to `Retry-After`; any other error its class's code and status, `SERVER_ERROR` / 500 for one that is not FrontMCP's. OAuth endpoints keep RFC 6749 `{ error, error_description }`, health and custom `http.routes` keep their formats, and a deployment missing a secret still answers `server_misconfigured` (#546). `httpRespond.rpcError`, `httpRespond.sessionExpired`, `httpRespond.sessionNotFound` and `httpRespond.noValidSessionError` are removed: build a refusal with `mcpRefusal(error, { id })` and the new classes (`SessionNotFoundError`, `SessionNotInitializedError`, `UnsupportedMediaTypeError`, `HttpMethodNotAllowedError`, `IpRejectedError`, `InvalidMcpRequestError`). `@frontmcp/testing` now hands a test the JSON-RPC error of a refused request on 2025 sessions too; a 401 or 403 keeps its code and `data` (`data.code`), and its message starts `HTTP 401` / `HTTP 403`; an `initialize` it refuses makes `connect()` throw with that message, then `data.code` and `errorId` on their own, then `data` as JSON (cut at 500 characters). To change: a client that parsed `{ error }` or plain text on the MCP endpoint reads the JSON-RPC `error` and its `data.code`; a hook or plugin that called the removed `httpRespond` helpers uses `mcpRefusal`.

**Before:**

```typescript
// 1.x: a hook throws new PublicMcpError('The desk is closed today', 'DESK_CLOSED', 409) — HTTP 409
{ "error": "The desk is closed today" }
// 1.x: any other error out of the request — HTTP 500, text/plain
Internal Server Error
// 1.x: DELETE / with another caller's Mcp-Session-Id — HTTP 404, text/plain
Session not found
// 1.x: a POST with Content-Type: text/plain — HTTP 415
{ "jsonrpc": "2.0", "id": null, "error": { "code": -32000, "message": "Unsupported Media Type: Content-Type must be application/json" } }
// 1.x: no token — HTTP 401, WWW-Authenticate: Bearer resource_metadata="..."
{ "error": "Unauthorized" }
```

**After:**

```typescript
// 2.0: the hook's PublicMcpError — HTTP 409
{ "jsonrpc": "2.0", "id": 11,
  "error": { "code": -32603, "message": "The desk is closed today", "data": { "code": "DESK_CLOSED", "errorId": "err_51", "timestamp": "..." } } }
// 2.0: any other error, in production — HTTP 500
{ "jsonrpc": "2.0", "id": 11,
  "error": { "code": -32603, "message": "Internal FrontMCP error. Please contact support with error ID: err_52",
             "data": { "code": "SERVER_ERROR", "errorId": "err_52", "timestamp": "..." } } }
// 2.0: the DELETE — HTTP 404
{ "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": "Session not found", "data": { "code": "SESSION_NOT_FOUND", ... } } }
// 2.0: the text/plain POST — HTTP 415
{ "jsonrpc": "2.0", "id": null,
  "error": { "code": -32600, "message": "Unsupported Media Type: Content-Type must be application/json", "data": { "code": "UNSUPPORTED_MEDIA_TYPE", ... } } }
// 2.0: no token — HTTP 401, the same WWW-Authenticate header
{ "jsonrpc": "2.0", "id": 1, "error": { "code": -32001, "message": "Unauthorized", "data": { "code": "UNAUTHORIZED", ... } } }
```

**Automatic fix:** no

## BC2-035: Job and workflow errors have their own classes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the job and workflow tools refused with plain `Error`s, masked in production as `SERVER_ERROR`, and an unknown run got a different code from each tool: `INVALID_INPUT` from `get_job_status`, a masked `SERVER_ERROR` from `get_workflow_status`, `JOB_RUN_NOT_FOUND` from `cancel_job` (#1704). In 2.0 each refusal is a FrontMCP error class with a public message and a remedy: a job or workflow tool an app imports by hand answers `JobsDisabledError` (`JOBS_DISABLED`, `Jobs system is not enabled` or `Workflows system is not enabled`) while jobs are off (a server with `jobs.enabled` off registers none of these tools itself); `get_job_status`, `get_workflow_status` and `cancel_job` all answer an unknown run, or one the caller may not see, with `JobRunNotFoundError` (`JOB_RUN_NOT_FOUND`, with `_meta.runId`); `register_workflow` answers a taken name with `JobAlreadyExistsError` (`JOB_ALREADY_EXISTS`, 409); `remove_workflow` answers a workflow declared in code with `INVALID_INPUT`, as `update_workflow` already did. `register_job`, `update_job` and `remove_job` are BC2-369. To change: a client that reads `INVALID_INPUT` or `SERVER_ERROR` for an unknown run reads `JOB_RUN_NOT_FOUND`; a client that matched these refusals by their text, or treated them as server errors, reads `_meta.code`.

**Before:**

```typescript
// 1.x: get_workflow_status({ runId: 'no-such-run' }), in production
{ "isError": true, "content": [{ "type": "text", "text": "Internal FrontMCP error. Please contact support with error ID: err_1a" }],
  "_meta": { "code": "SERVER_ERROR", "errorId": "err_1a", "timestamp": "2026-12-04T10:00:00.000Z" } }
// 1.x: get_job_status({ runId: 'no-such-run' })
{ "isError": true, "content": [{ "type": "text", "text": "Run \"no-such-run\" not found" }], "_meta": { "code": "INVALID_INPUT" } }
// 1.x: register_workflow({ name: 'greet', steps }) for a name taken, in production
{ "isError": true, "content": [{ "type": "text", "text": "Internal FrontMCP error. Please contact support with error ID: err_2b" }],
  "_meta": { "code": "SERVER_ERROR" } }
```

**After:**

```typescript
// 2.0: get_job_status, get_workflow_status or cancel_job({ runId: 'no-such-run' }); get_workflow_status names execute_workflow
{ "isError": true,
  "content": [{ "type": "text", "text": "Run \"no-such-run\" not found\nTo fix: Use a runId that execute_job returned to you" }],
  "_meta": { "runId": "no-such-run", "code": "JOB_RUN_NOT_FOUND", "errorId": "err_1a", "timestamp": "2026-12-04T10:00:00.000Z",
             "remedy": { "say": "Use a runId that execute_job returned to you" } } }
// 2.0: register_workflow({ name: 'greet', steps }) for a name taken
{ "isError": true, "content": [{ "type": "text", "text": "Workflow \"greet\" already exists\nTo fix: Register the workflow under another name" }],
  "_meta": { "code": "JOB_ALREADY_EXISTS", "errorId": "err_2b", "timestamp": "...", "remedy": { "say": "Register the workflow under another name" } } }
// 2.0: a job tool an app imports by hand, on a server whose jobs system is off
{ "isError": true, "content": [{ "type": "text", "text": "Jobs system is not enabled\nTo fix: Ask the server's operator to enable jobs with jobs: { enabled: true }" }],
  "_meta": { "code": "JOBS_DISABLED", "errorId": "err_3c", "timestamp": "...", "remedy": { "say": "..." } } }
```

**Automatic fix:** no

## BC2-036: OpenAPI adapter errors carry `_meta.code`

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

In 1.x a generated OpenAPI tool answered an upstream non-2xx status with `_meta: { status, errorCode: 'OPENAPI_ERROR' }` and no `_meta.code`, so a client keyed on `_meta.code` missed it, and an argument of the wrong shape (an object or array for a path, header or cookie parameter, a missing required parameter, a path parameter left unresolved, an input that is not an object) was a plain `Error`, masked in production as `TOOL_EXECUTION_ERROR` (#1704). In 2.0 an upstream failure is `_meta: { code: 'OPENAPI_UPSTREAM_ERROR', status, errorId, timestamp }` (`OpenApiUpstreamError`) and a refused redirect `_meta: { code: 'OPENAPI_REDIRECT_NOT_FOLLOWED', status, errorId, timestamp }`; `_meta.errorCode` is removed. The result's text is unchanged (`{ status, error, data }` as JSON). Argument shape problems (a list or an object of single values is none of them any more, see BC2-237) are `InvalidInputError` (`INVALID_INPUT`) with their message, in production too; the message names the parameter, never its value, which an `inputTransforms` injector may have filled in; a value the server's own security config supplies stays internal. To change: read `_meta.code` instead of `_meta.errorCode`, and `OPENAPI_UPSTREAM_ERROR` instead of `OPENAPI_ERROR`.

**Before:**

```typescript
// 1.x: getProduct({ id: 'missing' }), the API answers 404
{ "isError": true, "content": [{ "type": "text", "text": "{\"status\":404,\"error\":\"HTTP 404 error\",\"data\":{\"error\":\"Product not found\"}}" }],
  "_meta": { "status": 404, "errorCode": "OPENAPI_ERROR" } }
// 1.x: listProductReviews({ id: { nested: { deep: true } } }), in production
{ "isError": true, "content": [{ "type": "text", "text": "Internal FrontMCP error. Please contact support with error ID: err_4d" }],
  "_meta": { "code": "TOOL_EXECUTION_ERROR" } }
```

**After:**

```typescript
// 2.0: getProduct({ id: 'missing' }), the API answers 404
{ "isError": true, "content": [{ "type": "text", "text": "{\"status\":404,\"error\":\"HTTP 404 error\",\"data\":{\"error\":\"Product not found\"}}" }],
  "_meta": { "status": 404, "code": "OPENAPI_UPSTREAM_ERROR", "errorId": "err_4c", "timestamp": "2026-12-04T10:00:00.000Z" } }
// 2.0: listProductReviews({ id: { nested: { deep: true } } })
{ "isError": true, "content": [{ "type": "text", "text": "path parameter 'id' cannot be an object (operation 'listProductReviews')" }],
  "_meta": { "code": "INVALID_INPUT", "errorId": "err_4d", "timestamp": "..." } }
```

**Automatic fix:** no

## BC2-037: TaskConcurrencyLimitError's code is TASK_CONCURRENCY_LIMIT

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A task refused at `tasks.maxConcurrentPerSession` answered with `code: CONCURRENCY_LIMIT` in 1.x, the code the guard's `ConcurrencyLimitError` uses for a tool's own `concurrency` (#1704). In 2.0 `TaskConcurrencyLimitError` answers `TASK_CONCURRENCY_LIMIT`, with `maxConcurrent` in `_meta` (a `tools/call` result) or `data` (a JSON-RPC error), so a client can tell the per-caller task cap from a tool's concurrency limit. To change: a client that waits for a task to finish on `CONCURRENCY_LIMIT` also checks `TASK_CONCURRENCY_LIMIT`.

**Before:**

```typescript
// 1.x: a task over tasks.maxConcurrentPerSession
{ "isError": true, "content": [{ "type": "text", "text": "Too many tasks in progress for this caller (at most 16 at once). Wait for one to finish, or cancel one." }],
  "_meta": { "code": "CONCURRENCY_LIMIT", "errorId": "err_3d" } }
```

**After:**

```typescript
// 2.0
{ "isError": true, "content": [{ "type": "text", "text": "Too many tasks in progress for this caller (at most 16 at once). Wait for one to finish, or cancel one." }],
  "_meta": { "code": "TASK_CONCURRENCY_LIMIT", "maxConcurrent": 16, "errorId": "err_3d", "timestamp": "..." } }
```

**Automatic fix:** no

## BC2-038: create(), createDirect() and connect() see the HTTP authInfo

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the `authInfo` a tool saw depended on the entry point (#1705). `create()` and `createDirect()` without `authContext` ran as a signed-in user `{ iss: 'direct', sub: 'direct' }` with no scopes, with no `token`, `expiresAt` or principal, and `authContext.extra` replaced `extra` whole; `connect()` without `authToken` or `session.user` passed only `{ sessionId, transport }`. Over HTTP `authInfo` carries `token`, `clientId`, `scopes`, `expiresAt`, `user` and `extra` (`user`, `sessionId`, `sessionPayload`, `principalIssuer`, `principal`, and `tenant` when the token names one), and the transport adds the session it serves (`sessionId`). In 2.0 every in-process request carries those same keys. A request that names no caller (a direct call without `authContext.user`; a `connect()` client without `session.user` or an `authToken` that verifies to a user) runs as the anonymous caller an HTTP request without a token is served as: `user` is `{ sub: 'anon:<id>', iss: 'direct', name: 'Anonymous', scope }` with one id per session, `token` is `''` (or the `authToken` given), `scopes` are the server's `anonymousScopes` (public, transparent, local or remote mode; an empty list gives none; default `['anonymous']`), and `extra.principal.kind` is `'anonymous'`. So `this.auth.isAnonymous` is true, and `authProviders` credentials of `user` scope are not loaded for it. `authContext.extra` is merged over the fields FrontMCP sets. Unchanged: a caller you name (`authContext.user`, `session.user`, a verified `authToken`) runs as before, with issuer `direct` when its claims name none, and its scopes are the call's `scopes`, else a `scope` or `scp` claim of its `user` (1.x gave `[]`); HTTP requests; `sessionIdPayload`, which only an HTTP session has; a `connect()` request still also carries `transport`. To change: a tool or test that relied on the `direct` user names its caller (`{ authContext: { user: { sub: 'service' } } }` on the call, `session: { user: { sub: 'service' } }` on `connect()`); code that compared `authInfo.user.sub` with `'direct'` reads `this.auth.isAnonymous`.

**Before:**

```typescript
// 1.x: create() or createDirect() without authContext, what the tool's this.authInfo holds
{ sessionId: 'direct:…', user: { iss: 'direct', sub: 'direct' }, scopes: [], clientId: 'direct', extra: undefined }
// 1.x: connect() without authToken or session.user
{ sessionId: 'direct:…', transport }
```

**After:**

```typescript
// 2.0: every in-process request without a caller, like an HTTP request without a token
{ token: '', clientId: 'anon:5f0c…', scopes: ['anonymous'], expiresAt: undefined,
  user: { sub: 'anon:5f0c…', iss: 'direct', name: 'Anonymous', scope: 'anonymous' },
  extra: { user: { sub: 'anon:5f0c…', … }, sessionId: 'direct:…', sessionPayload: undefined, principalIssuer: undefined,
           principal: { kind: 'anonymous', sub: 'anon:5f0c…' } },
  sessionId: 'direct:…' }
// 2.0: name the caller a tool should run as
await server.callTool('whoami', {}, { authContext: { user: { sub: 'service' } } });
```

**Automatic fix:** no

## BC2-039: DirectMcpServer.callTool() answers as connect() and MCP clients get it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `DirectMcpServer.callTool()` (`create()`, `createDirect()`) threw what the tool failed with, though its JSDoc promised a `CallToolResult` (#1705): `InvalidInputError` for arguments that fail the input schema, and the error a tool threw or passed to `this.fail()` (a `PublicMcpError`, the `ToolExecutionError` that wraps a plain `Error`, ...). `connect()` and MCP clients got an `isError` result for the same calls. In 2.0 it answers as they do: the call resolves to the `isError` result of the error contract (BC2-029): the message as `content` text, `_meta.code`, `errorId`, `timestamp` and the class's public data, masked in production for an internal error, and logged once with its `errorId`. An error the user must act on (`TOOL_CREDENTIALS_REQUIRED`, `AUTHORIZATION_REQUIRED`) is that result with `_meta.authUrl`, since a direct call has no client to ask by URL elicitation. Unchanged: an unknown or hidden tool, a malformed call and a missing client capability still reject with the JSON-RPC error of BC2-030 (`McpError`, `-32602` or `-32021`); a disposed server still throws; `listJobs()`, `executeJob()`, `getJobStatus()` and the workflow methods, which call tools, answer the same way; `readResource()` and `getPrompt()` still reject. To change: code that caught a failed `server.callTool()` checks `result.isError` and reads `result._meta.code`; to keep a rejection, throw it yourself: `if (result.isError) throw new ToolCallError(name, result)`.

**Before:**

```typescript
// 1.x
try {
  await server.callTool('create-note', { title: 42 });
} catch (error) {
  error instanceof InvalidInputError; // true
}
```

**After:**

```typescript
// 2.0
const result = await server.callTool('create-note', { title: 42 });
result.isError; // true
result._meta?.code; // 'INVALID_INPUT'
// an unknown tool still rejects: McpError -32602, data.code TOOL_NOT_FOUND
await server.callTool('purge_cache', {});
```

**Automatic fix:** no

## BC2-040: The LLM adapters return tool results in one shape

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the `callTool()` of a `connectOpenAI()`, `connectLangChain()` or `connectVercelAI()` client parsed a tool's JSON text and returned an object only when its keys looked like FrontMCP's own result shape (#1705): `{ a: 1 }` came back as an object, `{ text: 'hi' }` (whose `text` is not a string array) as the JSON string, and the Vercel AI client returned `{ text: [...], images: [...] }` for a result of several blocks. Tools were listed under their own names, which OpenAI and Anthropic refuse when a name holds a character outside `A-Z a-z 0-9 _ -` (the `.` or `:` of a namespaced name) or is longer than 64 characters. In 2.0 each adapter has one shape. OpenAI and LangChain return a `string`: the result's text parts joined by new lines, as the tool sent them, so a JSON text stays a string (what their tool messages take). The Vercel AI client returns one JSON value: the result's `structuredContent` when it has one, else its text parsed when it is JSON, else the text. The three leave out images and other blocks that are not text. Every adapter but `connect()` lists a tool whose name a provider refuses under a stand-in name (`status-tools.get_status` becomes `status-tools_get_status`, ended by a hash when another tool has that name or it is too long), and `callTool()` takes that name back. Unchanged: `connectClaude()` returns the result's content blocks, images included; `connect()` returns the whole `CallToolResult`; a failed call still rejects with `ToolCallError`. To change: code that read fields of an OpenAI or LangChain result parses it first (`JSON.parse(result)`); code that read `text` or `images` arrays from a Vercel AI result reads the value itself, or uses `connect()` for images; code that looked a tool up by its server name in a formatted list maps it with `providerToolNamesFor(tools, platform)`.

**Before:**

```typescript
// 1.x: a connectOpenAI() client
await client.callTool('get_weather', { city: 'Paris' }); // { temperature: 18 } (an object)
await client.callTool('summarize', { id: 7 }); // '{"text":"Sunny"}' (a string)
(await client.listTools())[0].function.name; // 'status-tools.get_status', which OpenAI refuses
```

**After:**

```typescript
// 2.0: connectOpenAI() and connectLangChain() return the text, always a string
await client.callTool('get_weather', { city: 'Paris' }); // '{"temperature":18}'
await client.callTool('summarize', { id: 7 }); // '{"text":"Sunny"}'
// 2.0: connectVercelAI() returns one JSON value
await vercelClient.callTool('summarize', { id: 7 }); // { text: 'Sunny' }
// 2.0: a name the model takes, and callTool() takes it back
(await client.listTools())[0].function.name; // 'status-tools_get_status'
await client.callTool('status-tools_get_status', {});
```

**Automatic fix:** no

## BC2-041: Server providers are one instance per server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a `@FrontMcp({ providers })` provider is built once per endpoint: a server with a `standalone` app, or with `splitByApp`, has one scope per endpoint (the root, `/<app>`), and each builds its own instance and runs its `onBootstrap()`, `onReady()` and `onShutdown()`, so a database pool opens once per endpoint and a `@Duty` or `@Worker` is built once per endpoint, each copy waiting for one lease. In 2.0 the server builds it once, before any endpoint, and every endpoint uses that instance (#1706): `onBootstrap()` runs once before the endpoints are built, `onReady()` once after all of them, and `onShutdown()` once after every endpoint has stopped; a `@Duty` or `@Worker` takes one lease for the server, and an `App.esm()` hot reload or the rebuild of one endpoint never shuts it down. This is the path `@FrontMcp({ container })` already took, which stays for borrowing a host's instances. A provider marked `perEndpoint: true` (in `@Provider({ perEndpoint: true })` or on a provider object) is built once per endpoint, as in 1.x; it is valid only in `@FrontMcp({ providers })`, and `@App({ providers })` refuses it with `PerEndpointProviderError`. A shared provider that injects a token each endpoint builds for itself (`ScopeEntry`, `FrontMcpContextStorage`, `OffloadService`, `EventPublisher`, or a `perEndpoint` provider) fails startup with `ServerProviderScopeTokenError`, which names the provider, the token and both fixes. Unchanged: a server with one endpoint builds the provider once either way (but there too, a shared provider that injects an endpoint token fails startup); a provider with `scope: ProviderScope.CONTEXT` is still built for each request, in each endpoint; an app's own providers stay the app's; a server provider that names a framework token (`FrontMcpLogger`, ...) still loses to the endpoint's own. State a provider kept per endpoint on purpose (a cache keyed only by path, an auth client per app) is now shared: startup catches injected endpoint tokens, not intent. To prepare: check each server provider of a server with a `standalone` app or `splitByApp`; mark the ones that must stay per endpoint `perEndpoint: true`, or move them to the app's `providers`.

**Before:**

```typescript
@Provider({ name: 'db' }) class Db { constructor() { openPool(); } }
@FrontMcp({ info, apps: [MainApp, AdminApp /* standalone */], providers: [Db] })
// 1.x: two pools, one for / and one for /admin; onBootstrap, onReady and onShutdown run twice
```

**After:**

```typescript
@Provider({ name: 'db' })
class Db {
  constructor() {
    openPool();
  }
}
@FrontMcp({ info, apps: [MainApp, AdminApp /* standalone */], providers: [Db] })
// 2.0: one pool for both endpoints; each hook runs once
@Provider({ name: 'endpoint-cache', perEndpoint: true })
class EndpointCache {
  constructor(scope: ScopeEntry) {}
} // one per endpoint
```

**Automatic fix:** no

## BC2-042: An app's plugin hooks see only that app's entries

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the list hooks of a plugin installed on an app (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list` and `skills:filter`) run over every app's entries, so a plugin on `billing` that hides `internal_*` tools also hides another app's `internal_health`; feature flags worked around it with `judgedItems()`. A `tools/call` for a name no app has runs every app plugin's call hooks. In 2.0 an app's hooks see only that app's entries, list flows included (#1706): each app's list hook gets that app's slice of the list (with `appliesTo: 'uncovered-apps'`, also the entries of apps no instance of it covers; entries no app owns, such as SEP-2640 `skill://` resources, stay in every slice, as every hook judges them when they are served), and what it leaves there goes back in the slice's places, so the other apps' entries, the list's order and its pages stay as they were; an item it adds goes after its app's last entry. `appliesTo: 'all-apps'` hooks and the hooks of server-level plugins see the whole list. An `@Around` list hook wraps the whole stage, so it still sees every entry. A `tools/call` for a name no app has runs no app's hooks (under BC2-030 it is answered before any hook). CodeCall and Skilled OpenAPI mark their whole-list hooks `'all-apps'`, and feature flags read only their slice. The same plugin installed on two apps that contributes a tool (`ResultHandlesPlugin`'s `result_query`) lists it once, owned by the first app, and both apps' calls reach it; two different plugins that contribute a tool under one name stop startup with `EntryValidationError` naming both. Unchanged: a hook in a flow about one entry (`tools/call`, `resources/read`, `prompts/get`, `completion/complete`) already ran for its own app only. To prepare: give `appliesTo: 'all-apps'` to an app plugin's list hook that must see other apps' entries (dedupe, reorder, a catalog built from the whole list), or install the plugin on the server; rename one of two plugin tools that share a name.

**Before:**

```typescript
@Plugin({ name: 'hide-internal' })
class HideInternal {
  @ListToolsHook.Did('findTools') hide(ctx) {
    ctx.state.set(
      'tools',
      ctx.state.tools.filter(({ tool }) => !tool.name.startsWith('internal_')),
    );
  }
}
@App({ name: 'billing', plugins: [HideInternal] })
class Billing {}
// 1.x: ops' internal_health is hidden too, although the plugin is installed on billing only
```

**After:**

```typescript
// 2.0: the hook gets billing's tools only; ops' internal_health stays listed
@ListToolsHook.Did('findTools') hide(ctx) { /* ctx.state.tools: billing's tools */ }
// to see every app's tools, say so
@ListToolsHook.Did('findTools', { appliesTo: 'all-apps' }) hideEverywhere(ctx) { /* the whole list */ }
```

**Automatic fix:** no

## BC2-043: servingMode 'hybrid' is removed

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** medium

In 1.x, `servingMode: 'hybrid'` served the widget compiled at startup from its `ui://` resource, as `'static'` does, but only to clients detected as ChatGPT, Cursor or an MCP Apps host (one that declares the `io.modelcontextprotocol/ui` extension); every other client, Claude included, got no widget. Each of their results also carried `_meta['ui/component']` (`{ type, hash, toolName }`, no component code), `ui/type` and `ui/mimeType`, which no host reads. In 2.0 `'hybrid'` is gone from `WidgetServingMode`, so TypeScript that sets it no longer compiles. A JavaScript or JSON config, or a value cast past the type, still starts: it is served as `'static'` to every UI-capable client (Gemini still gets no UI), and startup logs one warning for each tool that sets it and one for each `@FrontMcp` or `@App` default. Results no longer carry `ui/component`, `ui/type` or `ui/mimeType` for it; an `'inline'` page (`ui/html` with its `ui/type` and `ui/mimeType`) is unchanged. In `@frontmcp/testing`, `hasToolUI()` no longer looks for `ui/component`: it is true when the result carries `_meta['ui/html']` or the tool's `tools/list` entry names `_meta.ui.resourceUri`, and it lists the tools once per connection when the test has not. A test that expected `false` for a widget served from its resource (`'static'`, `'direct-url'`, `'custom-url'`, or `'auto'` for ChatGPT) now gets `true`; assert `toNotHaveMetaKey('ui/html')` for "no page in the result". To prepare, set `servingMode: 'static'`.

**Before:**

```typescript
@Tool({ name: 'queue', ui: { template: Queue, servingMode: 'hybrid' } })
// ChatGPT, Cursor, MCP Apps: structuredContent, plus
// _meta: { 'ui/component': { type: 'react', hash, toolName: 'queue' }, 'ui/type': 'react', 'ui/mimeType': 'text/html;profile=mcp-app' }
// Claude and every other client: no widget
```

**After:**

```typescript
@Tool({ name: 'queue', ui: { template: Queue, servingMode: 'static' } })
// Every UI-capable client, Claude included: the widget from ui://widget/queue.html,
// and the result carries the data only (no ui/component, ui/type or ui/mimeType)
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-044: An ESM app's default namespace is its unscoped package name

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x an `App.esm()` app that sets neither `namespace` nor `name` takes its namespace and its app id from the full package name: `App.esm('@acme/status-tools')` lists `@acme/status-tools:get_status`, its id is `acme-status-tools`, and as a standalone app it is served at `/@acme/status-tools`. `@` and `/` are outside the characters the MCP spec allows in a tool name (`A-Z a-z 0-9 _ - .`). In 2.0 the default namespace is the package name without its scope, with any run of other characters turned into `-`: `status-tools`, so the tool is `status-tools.get_status` (BC2-045 makes `.` the separator), and the app id and standalone path are `status-tools` too (#1706). Two apps whose defaults give one id stop startup with `DuplicateAppIdError`, whose message names `namespace`: two un-namespaced apps of one package (1.x refused them too, as `"acme-deploy-tools"`; 2.0 names `"deploy-tools"`), and now also two packages of different scopes with one name, like `@acme/tools` and `@globex/tools`. Unchanged: a `namespace` you set is used as it is, and the id is still taken from it; an app that sets only `name` still uses it as its namespace and id; the app's `name` in logs is still the full package name; skills, agents, jobs and workflows keep their own names; `App.remote()` is unchanged. To prepare: give every `App.esm()` a `namespace`. `namespace: '@acme/status-tools'` keeps the 1.x prefix and app id; `frontmcp upgrade` adds it to every `App.esm()` call that sets neither `namespace` nor `name`, and lists the calls whose specifier or options are built at runtime. A standalone app with that namespace is served at `/acme-status-tools`; `name: '@acme/status-tools'` instead keeps `/@acme/status-tools` too, and `frontmcp upgrade` lists standalone calls for you to choose. A client that stored a tool name from such an app (saved approvals, allow-lists, `this.callTool()`, authorities or `availableWhen` rules naming the tool) needs the new name unless you pin the old namespace.

**Before:**

```typescript
// 1.x: the namespace and the app id come from the full package name
@FrontMcp({ info, apps: [App.esm('@acme/status-tools@^1')] })
// tools/list: "@acme/status-tools:get_status"; app id "acme-status-tools"; standalone path /@acme/status-tools
```

**After:**

```typescript
// 2.0: the unscoped package name, limited to the tool-name characters
@FrontMcp({ info, apps: [App.esm('@acme/status-tools@^1')] })
// tools/list: "status-tools.get_status"; app id "status-tools"; standalone path /status-tools

// What frontmcp upgrade adds: keeps the 1.x prefix ("@acme/status-tools.get_status") and app id
App.esm('@acme/status-tools@^1', { namespace: '@acme/status-tools' })
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-045: Namespaced names use . instead of :

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

In 1.x a namespaced name joins its parts with `:`: the tools, resources and prompts of an `App.esm()` or `App.remote()` app (`status:get_status`), and the full name of a tool, prompt, resource or agent, which is its owner's id and its name (`billing:refund`). `tools/list`, `prompts/list` and `resources/list` give the full name to two entries of one name from different apps, and `tools/call`, `prompts/get` and `this.callTool()` take it. The MCP spec allows only `A-Z a-z 0-9 _ - .` in a tool name, and its own examples are dotted, so in 2.0 the separator is `.` (#1706): `status.get_status`, `billing.refund`. There is no opt-out. A tool name longer than the spec's 128 characters (a long namespace counts) stops startup with `TOOL_NAME_TOO_LONG`. A name joined with `:` is no longer found: a call to `billing:refund` is answered as an unknown tool. In 1.x a dotted `owner.name` was read as `owner:name` when nothing else matched; in 2.0 it is the full name itself, so an alias equal to another tool's full name stops startup with `ToolAliasConflictError` (an alias equal to its own tool's full name is accepted). Two entries a client could not tell apart by name stop startup too: a tool or prompt named like another's full name (a tool `billing.refund` beside billing's `refund`), two of one full name (`a.b` + `c` and `a` + `b.c`), and a tool name two apps share whose full name, which `tools/list` gives each, is longer than 128 characters (`TOOL_NAME_COLLISION` for tools; a remote app's tool that collides is left out with a warning). What else follows the full name: the approval plugin's tool ids (stored approvals and `grantSessionApproval()`), the cache plugin's `toolPatterns` and invalidation targets, `publicAccess` lists, the call monitor's `entry`, and a widget's `ui://widget/<name>.html` URI. FrontMCP's LLM formats send names the providers accept (`^[a-zA-Z0-9_-]{1,64}$`): `connectOpenAI()`, `connectClaude()`, the LangChain and Vercel AI formats of the Direct client, and the agent adapters. Each other character becomes `_` (`status_get_status`), a name still too long or taken by another ends in a short hash, and the name the model calls back with is mapped to the MCP name. Unchanged: resource URIs (a resource's name gets the namespace, its URI stays the server's or the package's own), a name with no namespace and no clash, the full names of skills, jobs, workflows, channels and events, which no client sees, flow names (`tools:call-tool`), hook stages and storage keys, and the full names of skills, jobs and workflows. CodeCall's and the dashboard's own tools, `codecall:*` and `dashboard:*` in 1.x, are renamed too: see BC2-056. To prepare: replace `:` with `.` in every namespaced name a client, test, config or rule stores (allow-lists, saved approvals, `this.callTool()`, authorities rules, `publicAccess`, cache `toolPatterns`). Approvals and denials the approval plugin stored under a 1.x id (`billing:refund`), tool-scoped values the remember plugin stored under a tool's 1.x name, and an auth vault consent that selected a tool as `app:tool`, are read as a fallback when the 2.0 name has none, until 3.0; new ones are written under the 2.0 name and replace the 1.x copy of the same caller, and revoking or forgetting one covers the 1.x copy too. Every 1.x spelling is read: an owner id, namespace or tool name with a `.` (`billing:esm:refund` for `billing.esm.refund`, `acme.api:notes` for app `acme.api`). A skill's `tools` list may keep a package's own tool name (`echo` for `esm.echo`). Check that your clients accept `.` in tool names: FrontMCP checks ChatGPT, Claude (Desktop, Code and the API connector), Cursor and VS Code during the 2.0 alphas; if one rejects it, the separator becomes `__`.

**Before:**

```typescript
// 1.x: ':' joins a namespace or an owner and a name
App.esm('@acme/status-tools@^1', { namespace: 'status' }); // tools/list: "status:get_status"
// two apps with a tool `refund`: tools/list "billing:refund", "payments:refund"
await this.callTool('billing:refund', input);
```

**After:**

```typescript
// 2.0: '.' joins them; a tool name over 128 characters stops startup (TOOL_NAME_TOO_LONG)
App.esm('@acme/status-tools@^1', { namespace: 'status' }); // tools/list: "status.get_status"
// two apps with a tool `refund`: tools/list "billing.refund", "payments.refund"
await this.callTool('billing.refund', input);
// connectOpenAI(): the model sees "status_get_status"; callTool('status_get_status') reaches status.get_status
```

**Automatic fix:** no

## BC2-046: Concurrent identical cache misses run once

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

In 1.x each of several concurrent identical calls that miss the cache runs the tool, unless the plugin sets `singleFlight: true` (1.15, #1628), and a plugin registered without `singleFlight`, `keyBy` or `partition` logs a notice at startup. In 2.0 single-flight is on by default (#1643), in the memory and Redis stores: the first call runs the tool, and identical calls wait for the entry it stores, on Redis across instances through a lock. A wait ends after `waitMs` (10 seconds by default), and the call then runs the tool itself; when the first call fails, a waiting call runs the tool too. Calls with other arguments, another caller or another `keyBy` value run on their own, and a hit is served as before. `singleFlight: false` keeps each miss running, and `singleFlight: { waitMs }` sets the wait. To prepare: set `singleFlight: true` on 1.15 and run your tests, or set `singleFlight: false` for a cached tool whose concurrent calls must each run.

**Before:**

```typescript
// 1.x: three concurrent identical misses run the tool three times
CachePlugin.init({ type: 'redis', config: { host: 'cache', port: 6379 } });
```

**After:**

```typescript
// 2.0: they run it once; singleFlight: false keeps each miss running
CachePlugin.init({ type: 'redis', config: { host: 'cache', port: 6379 }, singleFlight: false });
```

**Automatic fix:** no

## BC2-047: The cache key holds the tenant and granted permissions

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** medium

In 1.x the identity part of a cache key is the caller alone: their subject or client id with the token's issuer, the tenant when `auth.tenant` is set (#1630), or a verified session. One caller signed in with narrower and broader access at different times shares one entry, so a result computed under broader access can be served under narrower access; `keyBy: keyByGrants` (1.15) keeps them apart, and a plugin registered without `singleFlight`, `keyBy` or `partition` logs a notice at startup. In 2.0 the default `partition` is the new `'grants'` (#1644): the key holds the caller, their tenant, and a hash of their granted scopes, roles and permissions, and of the apps their token names with `auth.incrementalAuth` (BC2-254), the value `keyByGrants` returns. 1.x entries are missed once after the upgrade, and a caller whose grants change gets new entries. The startup notice is removed. `partition: 'caller'` leaves the grants out of the key, as in 1.x, for the plugin or one tool; `partition: 'token'`, `keyByIdentity: false` (one entry for every caller, without grants) and your own `keyBy` are unchanged. To prepare: set `keyBy: keyByGrants` on 1.15 to see the hit rate the 2.0 key gives, or set `partition: 'caller'` where every grant of a caller must share one entry.

**Before:**

```typescript
// 1.x: alice with scope reports:read and alice with reports:read reports:admin share one entry
CachePlugin.init({ type: 'memory' });
```

**After:**

```typescript
// 2.0: they get an entry each; partition: 'caller' leaves the grants out, as in 1.x
CachePlugin.init({ type: 'memory', partition: 'caller' });
```

**Automatic fix:** no

## BC2-048: OTEL_EXPORTER_OTLP_ENDPOINT alone exports traces

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x setting `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) exports nothing unless a TracerProvider is registered; in 1.15.2 `observability.tracing.exportFromEnv: true` registers one that sends each span to that endpoint over OTLP/HTTP, and without the option startup logs a one-time warning that the variable is ignored. In 2.0 the variable alone turns the export on: a server with tracing on and no TracerProvider registered sends its spans to the endpoint, with no warning. The exporter reads the other `OTEL_EXPORTER_OTLP_*` variables (headers, timeout) itself and needs `@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/sdk-trace` installed (BC2-201); without them, startup says what to install. A TracerProvider you register (`setupOTel()` or your own) still wins, and `exportFromEnv: false` keeps the 1.x behaviour. It holds on a Cloudflare Worker too, where 1.x exported no traces at all: the Worker needs `@opentelemetry/sdk-trace` alone, which `frontmcp build --target cloudflare` bundles when it is installed, and which an entry of your own hands over with `registerOptionalModule('@opentelemetry/sdk-trace', sdkTrace)`.

A Worker with `observability.logging` now writes the log lines of its requests to the sinks it names, where 1.x wrote those of its start only. So a Worker with these options set sends data to the collector now that did not leave it before: with `{ type: 'otlp' }` its request logs, and with `OTEL_EXPORTER_OTLP_ENDPOINT` its traces. They hold what they hold on Node:

- **Traces:** the subject of the caller's token (`enduser.id`), the full address of each resource that is read, with its query, the path and the names a caller sent, and the messages and stacks of errors. `redactFields` does not apply to them. `tracing: { executionSpans: false }` leaves out the spans of tools, resources and prompts, and with them the subject, the resource addresses and the errors of the calls.
- **Log lines:** the user agent, the path and the names a caller sent, the messages and stacks of errors, and at level Debug the request's headers, the caller's address among them. `redactFields` applies to the attributes of a line, not to its message or an error's text. `logging: { includeStacks: false }` leaves the stacks out.

To keep the logs in, take the `otlp` sink out of `logging.sinks`, or set `logging: false` for no sink at all. To keep the traces in, set `tracing: { exportFromEnv: false }`, or `tracing: false` to record none.

To prepare: if the variable is set for another process and this server must not export, set `exportFromEnv: false`.

**Before:**

```typescript
// 1.x: OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318 exports nothing, with a one-time warning
observability: {
  tracing: true;
}
```

**After:**

```typescript
// 2.0: the same config sends each span to http://collector:4318/v1/traces
observability: {
  tracing: true;
} // tracing: { exportFromEnv: false } keeps the 1.x behaviour
```

**Automatic fix:** no

## BC2-049: The Anthropic adapter keeps a thinking model's thinking blocks

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the Anthropic adapter drops the `thinking` and `redacted_thinking` blocks of a reply, so a thinking model's next request after a tool call lacks them, and a request refused because of `temperature` (which models that think do not accept) fails the call; in 1.15.2 `keepThinking: true` keeps the blocks and resends a refused request without `temperature`, and without the option the first time either matters logs a one-time warning. In 2.0 `keepThinking` is on by default: each reply's thinking blocks are kept (on `AgentCompletion.thinking`) and sent back unchanged, ahead of the tool calls, with the tool results, as the API requires, and a request refused because of `temperature` is sent again without it, which later requests then leave out. It applies to `new AnthropicAdapter({ ... })` and to `@Agent({ llm: { provider: 'anthropic' } })`. Other adapters are unchanged. `keepThinking: false` keeps the 1.x behaviour, with no warning. To prepare: nothing for most agents; set `keepThinking: false` if your code relies on a refused `temperature` failing the call.

**Before:**

```typescript
// 1.x: thinking blocks dropped; a refused temperature fails the call
llm: { provider: 'anthropic', model, apiKey, temperature: 0.2 }
```

**After:**

```typescript
// 2.0: thinking blocks sent back with the tool results; a refused temperature is dropped and the request resent
llm: { provider: 'anthropic', model, apiKey, temperature: 0.2 } // keepThinking: false keeps 1.x
```

**Automatic fix:** no

## BC2-050: Ready workflow steps start without waiting for their batch

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a workflow runs the steps that are ready together as a batch, so a step one of them makes ready waits until the whole batch has ended, however long its other steps take; in 1.15.2 `startStepsWhenReady: true` starts each step as soon as the steps it depends on are done, and without the option the first run that keeps a ready step waiting logs a one-time warning. In 2.0 that is the default: a step starts once its dependencies are done and a `maxConcurrency` slot is free, with no warning. The steps, their results and the run's outcome are the same; only when a step starts changes, so steps that do not depend on each other can overlap more. `startStepsWhenReady: false` keeps the 1.x batches. To prepare: give a step that must wait for another a `dependsOn` naming it, rather than relying on batch order.

**Before:**

```typescript
// 1.x: follow starts after slow and fast have both ended
@Workflow({ name: 'export', steps: [{ id: 'slow', jobName: 'slow' }, { id: 'fast', jobName: 'fast' }, { id: 'follow', jobName: 'follow', dependsOn: ['fast'] }] })
```

**After:**

```typescript
// 2.0: follow starts as soon as fast has ended; startStepsWhenReady: false keeps the 1.x batches
@Workflow({ name: 'export', steps: [{ id: 'slow', jobName: 'slow' }, { id: 'fast', jobName: 'fast' }, { id: 'follow', jobName: 'follow', dependsOn: ['fast'] }] })
```

**Automatic fix:** no

## BC2-051: Optional parts of @frontmcp/sdk are optional peer dependencies

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `@frontmcp/sdk` depends on `croner` (cron schedules), `ioredis` (Redis storage) and `vectoriadb` (skill search), so every install carries them. In 2.0 they are optional peer dependencies (#1646): a package manager installs them only when your project lists them. With the HTTP peers gone too (BC2-002), the packages `npm i @frontmcp/sdk` resolves drop from 121 to 37 (counted from a lockfile of the SDK's own dependency tree). A feature used without its package fails where it needs it and names the package: a duty or a workflow on a `cron` schedule stops startup with `MissingPackageError` (`MISSING_PACKAGE`, `A cron schedule needs the croner package: install it with npm i croner`), `skills/search` answers `-32603` with `Skill search needs the vectoriadb package: install it with npm i vectoriadb`, and Redis storage (`redis` config, `REDIS_URL` or `REDIS_HOST`) throws `ioredis is required for Redis storage adapter. Install it with: npm install ioredis`. `frontmcp create` adds `ioredis` to a Node project that uses Redis. Unchanged: a server that uses none of these features runs as before, and `@frontmcp/uipack` (UI and widget tooling), `jose`, `js-yaml` and `semver` stay dependencies, because `tools/list`, auth and config loading use them on every server. To prepare: add `croner` if a duty or workflow uses `cron`, `ioredis` if the server stores anything in Redis, and `vectoriadb` if clients search skills.

**Before:**

```typescript
// 1.x: installed with the SDK
npm i @frontmcp/sdk
```

**After:**

```typescript
// 2.0: add the ones your server uses
npm i @frontmcp/sdk croner ioredis vectoriadb
```

**Automatic fix:** no

## BC2-052: Vercel KV storage is removed

**Package:** `@frontmcp/utils` | **Category:** removal | **Severity:** medium

In 1.x FrontMCP can keep its state in Vercel KV through `@vercel/kv`: `redis: { provider: 'vercel-kv' }` for sessions, transport persistence and the CachePlugin and RememberPlugin global stores, `type: 'vercel-kv'` with a `vercelKv` block in a `@frontmcp/utils` storage config (`createStorage()`, `tasks.storage`, ApprovalPlugin, `authProvidersVault.storage`), `RememberPlugin.init({ type: 'vercel-kv' })`, `skillsConfig.cache.redis.provider: 'vercel-kv'`, and auto-detection from `KV_REST_API_URL` and `KV_REST_API_TOKEN`; it warns once that 2.0 removes it (`VERCEL_KV_DEPRECATION`). Vercel moved every KV store to Upstash Redis and deprecated `@vercel/kv`. 2.0 removes the Vercel KV storage: `VercelKvStorageAdapter`, `createVercelKvClient`, `VercelKvAdapterOptions`, `VercelKvSessionStore`, `CacheVercelKvProvider`, `RememberVercelKvProvider` and the `@vercel/kv` peer dependency. Every place takes Upstash instead, over the same REST API through `@upstash/redis`: `redis: { provider: 'upstash' }`, `type: 'upstash'` with an `upstash` block, `RememberPlugin.init({ type: 'upstash' })` and `provider: 'upstash'` in the skills cache, each with `url` and `token` defaulting to `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. The SDK names follow: `isUpstashProvider`, `UpstashProviderOptions`, `UpstashSessionStore`, `CacheUpstashProvider`, `RememberUpstashProvider`, `UpstashNotSupportedError` (`UPSTASH_NOT_SUPPORTED`), `UpstashAsyncInitRequiredError` and `resolvesToUpstashTaskBackend`. A config that still names Vercel KV fails at startup with a message that names this entry and the Upstash setting: `InvalidDecoratorMetadataError` from `@FrontMcp`, `VercelKvRemovedError` from `createStorage()`, `RememberConfigurationError` from RememberPlugin, and an error from `frontmcp build --target cloudflare`. Auto-detection no longer reads `KV_REST_API_URL` and `KV_REST_API_TOKEN`. When both are set and it finds no other store, it warns once, and in production, where the fallback is `'error'`, `createStorage()` refuses to start on process memory with `VercelKvRemovedError` rather than lose the records the store kept: set `type: 'upstash'` with the values copied to `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` or passed as `upstash: { url, token }` (the Upstash store does not read the `KV_REST_API_*` variables), or `type: 'memory'` or `fallback: 'memory'` to keep a store in the process. Unchanged: the `redis` option's Upstash store does what the Vercel KV one did. It serves sessions, transport persistence and the plugin global stores, runs on Cloudflare Workers (compatibility date 2024-11-11 or later), and keeps the same keys, so a store Vercel migrated is read as before; tasks, elicitation, jobs, event subscriptions and HA still pass over it or refuse it (for tasks on Upstash, set `tasks.storage: { type: 'upstash', upstash: { enablePubSub: true } }`). To change: install `@upstash/redis`, replace `'vercel-kv'` with `'upstash'` (and a `vercelKv` block with `upstash`), and pass the store's `KV_REST_API_URL` and `KV_REST_API_TOKEN` as `url` and `token`, or set them as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. `frontmcp upgrade` makes these edits where the config is written as a literal, and adds `@upstash/redis` beside `@vercel/kv`. A server that reaches Redis over TCP can use `redis: { url: process.env.REDIS_URL }` instead: Upstash serves `rediss://` too.

**Before:**

```typescript
// 1.x: Vercel KV through @vercel/kv, KV_REST_API_URL and KV_REST_API_TOKEN by default
@FrontMcp({ redis: { provider: 'vercel-kv' } })
RememberPlugin.init({ type: 'vercel-kv' })
await createStorage({ type: 'vercel-kv', vercelKv: { keyPrefix: 'app:' } })
```

**After:**

```typescript
// 2.0: Upstash through @upstash/redis (npm i @upstash/redis); a migrated store keeps its URL and token
@FrontMcp({ redis: { provider: 'upstash', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] } })
RememberPlugin.init({ type: 'upstash' }) // UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN
await createStorage({ type: 'upstash', upstash: { keyPrefix: 'app:' } })
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-053: The pre-1.0 session options and transport.sessionMode are removed

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

In 1.x the pre-1.0 `@FrontMcp({ session })` option (`session.sessionMode`, `session.platformDetection`) and `transport.sessionMode` are accepted and ignored: whether the server keeps sessions follows `transport.protocol`, and platform detection is `transport.platformDetection`; a value other than `'stateful'` logs a startup warning. In 2.0 both are removed: the TypeScript config types no longer have them, and a config that sets either fails validation (`session is removed (BC2-053)`, `transport.sessionMode is removed (BC2-053)`). `SessionOptions`, `SessionOptionsInput`, `SessionOptionsInterface`, `sessionOptionsSchema` and `SessionModeOption` are removed from `@frontmcp/sdk`; `transport.protocol` and `transport.platformDetection` are unchanged. To change: delete `session` and `transport.sessionMode`, which changes nothing at runtime; to serve without sessions set `transport.protocol: 'stateless-api'`, and move a `session.platformDetection` you meant to `transport.platformDetection`. `frontmcp upgrade` deletes both from an `@FrontMcp({...})` config.

**Before:**

```typescript
// 1.x: accepted, ignored, and warned about at startup
@FrontMcp({ session: { sessionMode: 'stateless' }, transport: { sessionMode: 'stateless' } })
```

**After:**

```typescript
// 2.0: sessions follow transport.protocol
@FrontMcp({ transport: { protocol: 'stateless-api' } })
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-054: Error classes nothing throws are removed

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

In 1.x `@frontmcp/sdk` exports nine error classes that nothing in FrontMCP throws, each `@deprecated`: `InvalidResourceUriError` (`INVALID_RESOURCE_URI`), `SessionMissingError` (`SESSION_MISSING`), `RemoteDisconnectError`, `RemoteAuthorizationError`, `RemoteTransportError`, `RemoteUnsupportedTransportError`, `RemoteCapabilityNotSupportedError`, `RemoteConfigurationError` and `JobRunNotCancellableError` (`JOB_RUN_NOT_CANCELLABLE`), which `cancel_job` answered a workflow run with up to 1.13. 2.0 removes them. Every error class FrontMCP throws or answers with stays, the other remote errors included (`RemoteConnectionError`, `RemoteTimeoutError`, `RemoteToolNotFoundError`, `RemoteAuthError`, ...), so no answer a client gets changes. To change: drop imports and `instanceof` checks of the removed classes, or check the class FrontMCP throws instead (`UnauthorizedError` for a missing session, `InvalidInputError` or `ResourceNotFoundError` for a bad resource URI); a server that threw one of them itself throws `ToolError` or its own `PublicMcpError` subclass. Code that checked `JOB_RUN_NOT_CANCELLABLE` reads the run's state instead: `cancel_job` cancels workflow runs since 1.14.

**Before:**

```typescript
// 1.x: exported and @deprecated, never thrown by FrontMCP
import { RemoteTransportError, SessionMissingError } from '@frontmcp/sdk';

if (error instanceof SessionMissingError) relogin();
```

**After:**

```typescript
// 2.0: removed; check the classes FrontMCP throws
import { UnauthorizedError } from '@frontmcp/sdk';

if (error instanceof UnauthorizedError) relogin();
```

**Automatic fix:** no

## BC2-055: The Orchestrated auth option aliases are removed

**Package:** `@frontmcp/auth` | **Category:** removal | **Severity:** low

In 1.x `@frontmcp/auth` and `@frontmcp/sdk` export `@deprecated` aliases from the time the local and remote modes were one `orchestrated` mode: `orchestratedLocalSchema`, `orchestratedRemoteSchema`, `OrchestratedLocalOptions(Input)`, `OrchestratedRemoteOptions(Input)`, `OrchestratedAuthOptions(Input)`, `OrchestratedLocalOptionsInterface`, `OrchestratedRemoteOptionsInterface`, `OrchestratedAuthOptionsInterface` and `OrchestratedType`. 2.0 removes them. The names they aliased are unchanged (`localAuthSchema`, `remoteAuthSchema`, `LocalAuthOptions`, `RemoteAuthOptions`, `LocalOrRemoteAuthOptions` and their `Input` and `Interface` forms), as are `isOrchestratedLocal()` and `isOrchestratedRemote()`. To change: import the names they aliased; for `OrchestratedType`, use `'local' | 'remote'`. `frontmcp upgrade` renames the imports and their uses, keeping an `as` alias, the key of a `{ name }` property and the name an `export { name }` exports; in a file that already uses the new name, it imports the new name `as` the old one.

**Before:**

```typescript
// 1.x: deprecated aliases
import { orchestratedLocalSchema, type OrchestratedLocalOptions } from '@frontmcp/auth';
```

**After:**

```typescript
// 2.0: the names they aliased
import { localAuthSchema, type LocalAuthOptions } from '@frontmcp/auth';
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-056: CodeCall's and the dashboard's tools are named with .

**Package:** `@frontmcp/plugin-codecall`, `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** high

In 1.x CodeCall's tools are `codecall:search`, `codecall:describe`, `codecall:execute`, `codecall:invoke`, `codecall:searchSkills`, `codecall:searchKnowledge`, `codecall:resume`, `codecall:status` and `codecall:cancel`, a run's journal names a script's `keep()` and `recall()` `codecall:keep` and `codecall:recall`, and the dashboard's tools are `dashboard:graph`, `dashboard:list-tools` and `dashboard:list-resources`. The MCP spec allows only `A-Z a-z 0-9 _ - .` in a tool name, so in 2.0 each `:` is a `.`, as in every other namespaced name (BC2-045): `codecall.execute`, `codecall.keep`, `dashboard.graph` (#1706). There is no opt-out, and a call to a 1.x name is answered as an unknown tool. A script still cannot call a CodeCall tool: `callTool()` refuses both `codecall.` and `codecall:` names with `SELF_REFERENCE`, and the tool policy hides both from `codecall.search`. A run paused under 1.x and resumed under 2.0 replays its journal's `codecall:keep` and `codecall:recall` as `codecall.keep` and `codecall.recall`; one whose journal names another tool by a 1.x `owner:name` is not resumed (`codecall.resume` answers `denied` and says why): run its script again with the 2.0 names. Unchanged: what each tool does, its input and its output; `tools/list` in `codecall_only` mode still shows only CodeCall's tools; the dashboard's tools are still listed on its own MCP endpoint only; provider, flow and hook names (`codecall:config`, `tools:call-tool`) and the audit events (`codecall:execution:start`, `codecall:search:performed`). To prepare: replace the 1.x names wherever you store them: tests that call these tools, client allow-lists, approval or budget rules that name them, system prompts and skill instructions that tell the model which tool to call. `frontmcp upgrade` rewrites every TypeScript or JavaScript string that is exactly one of these names, in the same quotes, and lists strings and templates that hold one among other text (a prompt, say), for you to change by hand; it does not touch Markdown, JSON or YAML. A model learns the names from `tools/list`, so an agent that lists the tools each session needs nothing.

**Before:**

```typescript
// 1.x: CodeCall's and the dashboard's tools have ':' in their names
// tools/list: "codecall:search", "codecall:describe", "codecall:execute", "codecall:invoke", "codecall:resume", ...
await mcp.tools.call('codecall:execute', { script });
// a script's journal: { tool: 'codecall:keep', kind: 'keep', ... }
// the dashboard's MCP endpoint: "dashboard:graph", "dashboard:list-tools", "dashboard:list-resources
```

**After:**

```typescript
// 2.0: the same tools, named with '.'
// tools/list: "codecall.search", "codecall.describe", "codecall.execute", "codecall.invoke", "codecall.resume", ...
await mcp.tools.call('codecall.execute', { script });
// a script's journal: { tool: 'codecall.keep', kind: 'keep', ... }
// the dashboard's MCP endpoint: "dashboard.graph", "dashboard.list-tools", "dashboard.list-resources
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-057: Entry schemas take any Standard Schema or JSON Schema, and parseInput() is async

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a tool's `inputSchema` is a Zod raw shape only (`ToolInputType` is `z.ZodRawShape`), its `outputSchema` a Zod schema, a raw shape or an output literal, and `ToolEntry.parseInput()` returns the parsed arguments synchronously (#1627). In 2.0 both take any Standard Schema v1 (Zod, Valibot, ArkType, Effect Schema, ...) or a plain JSON Schema object as well: `ToolInputType` is `EntrySchema` (`z.ZodRawShape | StandardSchemaV1 | JsonSchemaObject`), a Standard Schema validates through its own `~standard.validate`, which may be async, and a JSON Schema object through the MCP SDK's validator, so `parseInput()` returns a Promise. `tools/list` lists the schema's Standard JSON Schema (`~standard.jsonSchema`), the JSON Schema object as given, or the new `inputJsonSchema` / `outputJsonSchema`; a schema with none, or an input whose JSON Schema is not an object, stops startup with `EntrySchemaError` (`ENTRY_SCHEMA_INVALID`) naming the tool. Arguments a non-Zod schema refuses answer the same `INVALID_INPUT` `isError` result as Zod's, each issue with its `path` and `message`. What stays the same: Zod raw shapes and Zod schemas validate, list and infer as in 1.x, and `@frontmcp/testing` matchers are unchanged. Jobs, agents and workflows take the same schemas: `JobEntry.parseInput()` and `AgentEntry.parseInput()` return a Promise too, jobs and agents take `inputJsonSchema` / `outputJsonSchema`, and a workflow's `inputSchema` validates the same way. `@frontmcp/plugin-cache`'s `ValidatedInputs` returns a Promise for the same reason. To change: `await tool.parseInput(...)`, and narrow `tool.inputSchema` or `metadata.inputSchema` before reading it as a Zod raw shape (code that passed it to `z.object()` no longer compiles). 1.x gives no notice.

**Before:**

```typescript
// 1.x: tool.inputSchema is a z.ZodRawShape and parseInput() answers at once
const shape: z.ZodRawShape = tool.inputSchema;
const args = tool.parseInput({ name: 'forecast', arguments: { city: 'Paris' } });
```

**After:**

```typescript
// 2.0: inputSchema is a raw shape, a Standard Schema or a JSON Schema object, and parseInput() is async
const listed = tool.getInputJsonSchema();
const args = await tool.parseInput({ name: 'forecast', arguments: { city: 'Paris' } });
```

**Automatic fix:** no

## BC2-070: Connect links open only in a browser signed in as their user

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the connect links of `local` and `remote` mode, the `this.credentials` connect page and the connect page of an `authProvidersVault` provider that declares `connect`, opened in any browser: anyone who obtained an unused link (from the model, a log or a forwarded message) could submit a credential through it for the link's user, and a user could be tricked into entering their own secret on a link made for someone else (#1694). In 2.0 a browser sign-in that ends on this server (`/oauth/callback`, or the upstream provider's callback in remote mode) sets an HttpOnly, SameSite=Lax cookie, `frontmcp_browser` (`__Host-frontmcp_browser` over https), that names the users who signed in in that browser, the latest five, each for 30 days, signed with the server's JWT secret; with `auth.tenant` a user is named with their issuer and tenant, so the same subject in another tenant is another user. Both connect pages open only in a browser whose cookie names the user the link was made for. Anywhere else GET and POST answer 403 `signed_in_browser_required` with a page that names the account and says to open the link where that user signed in, and the link stays usable: no attempt is taken and it is not used up. A caller who never signed in in a browser on this server (a client-credentials token, a token from another issuer through `additionalIssuers`) can't open their links. Unchanged: `transparent`, `public` and `static` mode, where the server runs no browser sign-in, so their connect links are not bound to a browser; the single use, the five attempts and the ten-minute lifetime of a link; the `isError` result and the URL elicitation that carry it (BC2-031). New: a confirmation code, which `authProvidersVault.confirmationCode: true` turns on for its pages where links are bound to a signed-in browser, and which is on by default for both pages where they are not (BC2-228). Each connect page a client is asked to open by URL elicitation then asks for a code shown only in the elicitation's message (`... The page asks for this confirmation code: K7QM-2XRA`); the page takes a value only with it, and a wrong code uses one of the five attempts. Where links are bound to a signed-in browser, the link the model gets in an `isError` result asks for no code, also for a client that declared URL-mode elicitation when the answer asks it nothing (a 2026-07-28 retry that carries its answer, another provider without a connect page, a task). Where they are not (`transparent` mode, `requireSignedInBrowser: false`), every link asks for the code. A client without URL-mode elicitation that shows forms is first shown the code in a form elicitation with an empty form (`... the connect page asks for this confirmation code: K7QM-2XRA. ...`): in-band on a session, and on 2026-07-28 an `input_required` round whose retry gets the same link (#1849). Once the user accepts it, the `isError` result gives the model that link, which takes a value only with the code. A decline, a client that shows no elicitation, and a task get no link, so the provider can't be connected there. Connect links carry a new kind, so a 1.x server refuses a link a 2.0 server made and a 2.0 server refuses one a 1.x server made: during a rolling upgrade or a rollback, a link opened on the other version answers as an invalid link, and the user runs the tool again for a new one. To change: nothing where users open links in the browser they signed in to the server with. A deployment whose users don't sign in in a browser, or a test that opens a link over plain HTTP without the sign-in's cookies, sets `auth: { connect: { requireSignedInBrowser: false } }` (or, for a test, signs in with the cookie jar it opens the link with).

**Before:**

```typescript
// 1.x: alice's connect link, opened in a browser that never signed in, or where bob signed in
GET  /oauth/connect?token=...   // 200, the connect form
POST /oauth/connect             // keeps the value as alice's credential
```

**After:**

```typescript
// 2.0: the same link
GET  /oauth/connect?token=...   // 403 signed_in_browser_required: "This connect link is for alice@example.com. ..."
POST /oauth/connect             // 403, no attempt taken: the link still works for alice
// 2.0: in the browser alice signed in with (its frontmcp_browser cookie names her)
GET  /oauth/connect?token=...   // 200, the connect form
// 2.0: a server whose users never sign in in a browser
auth: { mode: 'local', connect: { requireSignedInBrowser: false } }
// 2.0: a code shown only with the URL elicitation, here too (the default where no browser binds the links, BC2-228)
authProvidersVault: { confirmationCode: true, providers: [/* ... */] }
// 2.0, links bound to no browser, a client with forms but no URL elicitation: the code by form, then the link
elicitation/create { mode: 'form', message: '... confirmation code: K7QM-2XRA. ...' }   // accepted
{ "isError": true, "_meta": { "authUrl": "https://server/oauth/connect?token=..." } }   // asks for K7QM-2XRA
```

**Automatic fix:** no

## BC2-071: Global authProviders credentials are independent of the caller

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x the context passed to an `authProvidersVault` provider's `factory` and `refresh` carried the current caller (`sessionId`, `userSub`, `userKey`, `userEmail`, `userName`) whatever the provider's scope, so a `global` factory that picked a credential by `userSub` stored the first caller's credential for every caller until its TTL; and any request could call `this.authProviders.refresh(name)` or `get(name, { forceRefresh: true })` on a `global` provider and replace the credential every caller shares (#1692). In 2.0 a `global` provider's `factory` and `refresh` get only `vault`, `metadata` and, on refresh, `existingCredential`: `sessionId`, `userSub`, `userKey`, `userEmail`, `userName`, `appId` and `toolId` are absent, and `CredentialFactoryContext.sessionId` is optional in the type. A request's `refresh(name)` or `get(name, { forceRefresh: true })` of a `global` provider throws `CredentialChangeRefusedError` (code `CREDENTIAL_CHANGE_REFUSED`) before anything runs, and the stored credential is unchanged, unless the provider sets `refreshableByCaller: true`. Unchanged: `user` and `session` providers, whose factory gets the caller and whose caller can refresh them; a `global` credential that is missing or expired is still acquired by the factory on the next `get()`; `set()`, `rotate()` and `revoke()` of a `global` provider were already refused. Also new: the `refresh` function gets the provider's `metadata`, as the factory does. To change: a `global` factory that reads the caller moves to `scope: 'user'` (or `'session'`), or reads its secret from the environment or a secret manager; a factory that reads `ctx.sessionId` as a string handles `undefined`; a `global` provider whose tools refresh it on a 401 sets `refreshableByCaller: true`.

**Before:**

```typescript
// 1.x
authProvidersVault: {
  providers: [{
    name: 'billing',
    scope: 'global',
    loading: 'lazy',
    factory: async ({ userSub }) => ({ type: 'bearer', token: await tokenOf(userSub) }), // first caller's, for everyone
  }],
}
await this.authProviders.refresh('billing'); // any request replaces the shared credential
```

**After:**

```typescript
// 2.0: a global factory gets no caller; userSub is undefined here
authProvidersVault: {
  providers: [
    { name: 'billing', scope: 'global', loading: 'lazy',
      factory: async () => ({ type: 'bearer', token: process.env.BILLING_API_KEY! }) },
    { name: 'search', scope: 'global', loading: 'lazy', refreshableByCaller: true,
      factory: async () => ({ type: 'bearer', token: await mintSearchToken() }) },
    { name: 'crm', scope: 'user', loading: 'lazy',
      factory: async ({ userSub }) => ({ type: 'bearer', token: await tokenOf(userSub) }) },
  ],
}
await this.authProviders.refresh('billing'); // throws CredentialChangeRefusedError; the stored key is unchanged
await this.authProviders.refresh('search');  // allowed: refreshableByCaller: true
```

**Automatic fix:** no

## BC2-072: Credentials stay out of tool results, and serialize redacted

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a tool could return or throw a credential it read with `this.authProviders.get()` (`return { token: resolved.credential.accessToken }`), and `JSON.stringify()` or a logger printed every token of a resolved credential, so a credential reached the client, the model or the logs by mistake (#1673). In 2.0 a credential value that `this.authProviders.get()`, `getMany()`, `headers()`, `refresh()` or `this.fetch(url, { credentials: { provider } })` resolved during a request is replaced with `[REDACTED]` wherever the tool's answer carries it: `content` text, `structuredContent` and `_meta`, and the message, stack and `data` of an error the tool throws or passes to `this.fail()`. The server logs one warning per request that names the tool and the provider, never the value. The values looked for are a credential's secret members (tokens, keys, passwords, private keys, passphrases, the `Basic` value of a `basic` credential, and every value in `custom` data, and the members named as secrets in `service_account` keys) that are at least 8 characters long; a request that resolved no credential is not scanned. Also, the credential `get()`, `getMany()` and `refresh()` return serializes redacted: `JSON.stringify()` and `util.inspect()` show `[REDACTED]` for those members. Reading a member (`resolved.credential.accessToken`) still gives the value, and a spread (`{ ...resolved.credential }`) is a plain copy that serializes it. Unchanged: what `headers()` returns, what `this.fetch()` sends upstream, and what `set()` and `rotate()` keep, a credential `get()` returned included. To change: send credentials with `this.fetch(url, { credentials: { provider } })` or `headers()` and keep them out of what a tool returns or throws. Code that hashes `JSON.stringify(resolved.credential)`, for a cache key, hashes a spread copy instead: the redacted text is the same for every caller. A server whose tools must answer with a credential (a token-minting tool) sets `authProvidersVault: { redactToolResults: false }`.

**Before:**

```typescript
// 1.x
const github = await this.authProviders.get('github');
this.logger.info('github credential', github); // the log shows the token
return { token: github?.credential.type === 'oauth' ? github.credential.accessToken : null }; // so does the client
```

**After:**

```typescript
// 2.0: the same tool answers { token: '[REDACTED]' }, and the server warns once:
//   Tool "whoami" answered with the credential of authProviders provider "github"; it was replaced with [REDACTED]. ...
this.logger.info('github credential', github); // { ..., credential: { type: 'oauth', accessToken: '[REDACTED]', ... } }
// 2.0: send the credential instead of returning it
const response = await this.fetch('https://api.github.com/user', { credentials: { provider: 'github' } });
return await response.json();
// 2.0: a server whose tools must answer with credentials
authProvidersVault: { redactToolResults: false, providers: [/* ... */] }
```

**Automatic fix:** no

## BC2-073: Credential factory, refresh and source errors are logged and answered without their message

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x an error that an `authProvidersVault` provider's `factory` or `refresh`, or `authProvidersVault.source`, threw was logged at warn level with its message and stack, and a factory or source error came out of `this.authProviders.get()` as it was: the client got its message in development (`TOOL_EXECUTION_ERROR`), and the server's error log printed it in production. Upstream messages can carry tokens, keys or personal data (#1675). In 2.0 `get()`, `headers()`, `this.fetch(url, { credentials: { provider } })`, `revoke()` and `revokeAll()` throw `CredentialProviderFailedError` in place of it: code `CREDENTIAL_PROVIDER_FAILED`, status 502, with `provider`, `stage` (`'factory'`, `'refresh'` or `'source'`) and `failure` (`{ name, code, status }` of the original). Its message is fixed and names only the provider, and the client gets it with the error ID in production and development alike: `The credential of auth provider "crm" could not be loaded (error ID: err_...)`. The server logs one warning with the same text, the error ID and `{ name, code, status }`; the original message is logged only at debug level, with credential values replaced with `[REDACTED]`: those of the credential a refresh was given, and values that look like one (`Bearer ...`, a JWT, a URL's password, `api_key=...`, `"token": "..."`). The vault's storage errors are logged the same way, and the `CredentialStorageError` a failed vault read throws names the storage error's class instead of quoting its message. `EagerLoadResult.failed` holds the `CredentialProviderFailedError`. Unchanged: `refresh()` still answers null when the refresh throws, `getMany()` still leaves a failed provider out, and a factory that returns null is not an error. To change: code that caught the factory's or the source's own error (by class, message or one of its properties) catches `CredentialProviderFailedError`, or reads code `CREDENTIAL_PROVIDER_FAILED`, and handles the upstream detail inside the factory; a test that pinned the factory's message in a tool's answer reads the new one. To see the original messages while debugging, run with `FRONTMCP_LOG_LEVEL=debug` (or `logging: { level: LogLevel.Debug }`); keep production at `info`, since only values that look like a credential are redacted at debug level.

**Before:**

```typescript
// 1.x
factory: async () => {
  throw new Error(`CRM refused api_key=${key}`); // logged at warn, with the key
},
// the tool's answer in development: Tool "sync" execution failed: CRM refused api_key=...
```

**After:**

```typescript
// 2.0: the same factory
// the tool's answer: The credential of auth provider "crm" could not be loaded (error ID: err_3f9c...)
// warn:  The credential of auth provider "crm" could not be loaded [err_3f9c...] { name: 'Error', status: 401 }
// debug: The credential of auth provider "crm" could not be loaded [err_3f9c...]: CRM refused api_key=[REDACTED]
try {
  await this.authProviders.get('crm');
} catch (error) {
  if (error instanceof CredentialProviderFailedError && error.failure.status === 401) this.fail('Reconnect the CRM');
  throw error;
}
```

**Automatic fix:** no

## BC2-074: revokeAll() and deleteUser() find credentials through a per-caller index

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x `this.authProviders.revokeAll()` and the vault's `deleteUser()` found a caller's credentials by listing the store's keys by pattern (`<vault key>:*`): a SCAN of the whole keyspace on Redis, which grows with every caller (#1674). In 2.0 the vault keeps an index per caller: a set under `<vault key>#index` (`user:<hash>#index`, `session:<hash>#index`, `global#index` after the vault's prefix, see BC2-377) that names the providers whose credential it keeps, written beside each credential and living as long as the longest of them. `revokeAll()` and `deleteUser()` read that set and the registered providers' names, and never list keys, on Redis, Redis Cluster (one key per command), Upstash, SQLite and memory; `StorageAdapter` gains the optional `addToSet()`, `removeFromSet()` and `setMembers()` for it. A credential kept by 1.x is not in the index: one of a registered provider is still found by its name, and any credential read is indexed then. Only a 1.x credential of a provider you no longer register is missed, unless `authProvidersVault.legacyKeyScan: true` lists keys by pattern as 1.x did. A store without sets (Cloudflare KV, the file system, an `{ adapter }` without `addToSet`) is always listed by pattern. Also new, not breaking: a provider's `onRevoke(credential, ctx)` revokes the credential upstream (RFC 7009) before the copies are deleted, and `strictRevoke` keeps them when it fails; an `authProvidersVault.source` with the optional `listConnections(request)` names the connections it keeps for a caller, so `revokeAll()` and `deleteUser()` also revoke upstream the named connections only the source keeps; `CredentialFailureStage` gains `'revoke'` and `CredentialUseType` gains `'revoke-error'`. Unchanged: what `revoke()`, `revokeAll()` and `deleteUser()` delete and return for registered providers, and `global` credentials stay. To change: a script that lists `authproviders:*` keys and reads each with GET skips the `#index` keys (on Redis they are sets, and GET answers WRONGTYPE); a server that removed providers while keeping their credentials sets `legacyKeyScan: true` until those expire (the longest `storedTtl`, else `defaultCacheTtl`), then removes it; a switch over `CredentialUseType` or `CredentialFailureStage` handles the new member.

**Before:**

```typescript
// 1.x: revokeAll() and deleteUser() SCAN the whole Redis keyspace for authproviders:user:<hash>:*
const revoked = await this.authProviders.revokeAll();
```

**After:**

```typescript
// 2.0: one SMEMBERS of authproviders:user:<hash>#index per caller, plus the registered providers
const revoked = await this.authProviders.revokeAll();
// 2.0: also find what 1.x kept for providers no longer registered, until it expires
authProvidersVault: { legacyKeyScan: true, providers: [/* ... */] }
```

**Automatic fix:** no

## BC2-075: authProviders provider names can't hold ":"

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x a provider in `authProvidersVault.providers` could have any non-empty name. 2.0 lets a caller keep several credentials of one `user` or `session` provider, one per named connection, such as a personal and a work account (#1678): set `connections: true` on the provider and pass `{ connection: 'work' }` to `this.authProviders.get()`, `headers()`, `set()`, `revoke()` and the others, `this.fetch({ credentials: { provider, connection } })`, or a tool's `authProviders: [{ name, connection }]`. A named connection is kept under `<vault key>:<provider>:<connection>`, so `:` separates the provider from the connection, and a provider name that holds `:` stops the server from starting with `AuthInvalidInputError` (`a provider name cannot hold ":"`). `connections: true` on a `global` provider is refused the same way. Unchanged: a call without `connection` (or with `'default'`) reads and writes the default connection, under the key a credential always had, so credentials kept before read as they did; a provider without `connections` behaves as in 1.x. New, not breaking: `ResolvedCredential`, the factory context, the `onRevoke` context, `CredentialSourceRequest` and the change and use events carry `connection` for a named one, a `delete()` of `revokeAll()` carries `allConnections: true` for a provider with connections, the audit line logs `connection`, and a refused call names a missing connection `<provider>:<connection>` in `providers`. To change: rename a provider whose name holds `:` (for example `crm:eu` to `crm-eu`) in `authProvidersVault.providers` and in every tool's `authProviders`; its kept credentials are under the old name, so its users acquire or connect them again.

**Before:**

```typescript
// 1.x: any non-empty name
authProvidersVault: {
  providers: [{ name: 'crm:eu', scope: 'user', loading: 'lazy', factory }];
}
```

**After:**

```typescript
// 2.0: no ":" in a provider name; several accounts are connections of one provider
authProvidersVault: {
  providers: [{ name: 'crm', scope: 'user', loading: 'lazy', connections: true, factory }];
}
const eu = await this.authProviders.get('crm', { connection: 'eu' });
```

**Automatic fix:** no

## BC2-076: Browser key records in IndexedDB are encrypted at rest

**Package:** `@frontmcp/utils` | **Category:** change | **Severity:** medium

In 1.x `createKeyPersistence()` in a browser (`type: 'auto'` and `'indexeddb'`) kept its key records, the secrets and private JWKs `KeyPersistence` hands out, as clear JSON in IndexedDB under `frontmcp:keys:<kid>` (database `frontmcp`, store `kv`), where any script on the origin and anything that reads the browser profile could read them; `IndexedDBStorageAdapter` had no encryption and didn't declare `writesPlaintext`, so `requireEncryptedStorage` accepted it (#1691). In 2.0 both paths encrypt each record with AES-256-GCM, bound to its key id, under `frontmcp:keys-v2:<kid>`: with `encryptionKey` when given, else with a non-extractable WebCrypto key created once and kept in IndexedDB (database `frontmcp-key-persistence`, id `frontmcp:indexeddb-keys:`), as the localStorage path already does. When it opens, each clear-text record 1.x wrote is encrypted once and deleted; where an encrypted copy exists (a tab still running 1.x wrote the clear one later) the encrypted one is kept and the clear one deleted, unless the key in use cannot read that copy: then the clear one is kept and `createKeyPersistence()` throws `IndexedDBKeyMigrationError` (also in `'auto'`, which then does not fall back to another store). The move runs on every open in 2.x, so an app that upgrades from any 1.x version keeps its keys; apart from it no record is read as clear text, and a clear-text record under `frontmcp:keys-v2:` reads as missing. Without WebCrypto (a page served over plain `http://` other than localhost) or IndexedDB, and with no `encryptionKey`, `'indexeddb'` throws `IndexedDBKeyRequiredError` and leaves the 1.x records as they are, and `'auto'` falls back to localStorage, then to memory with one warning. A record the session's key doesn't read (another `encryptionKey`, or a deleted kept key) reads as missing, and writing it throws `UnreadableKeyRecordError`. `IndexedDBStorageAdapter` gains `encryptionKey` and `bindRecordKey` and declares `writesPlaintext` (true without a key), so `requireEncryptedStorage: true` refuses a plain one with `PlaintextKeyStorageError`, as it refuses a plain `LocalStorageAdapter`. Unchanged: the `KeyPersistence` API and the key data it returns, the localStorage path, Node's filesystem default, and a `new IndexedDBStorageAdapter()` without a key, which still stores clear text. To change: most apps change nothing, since the first 2.0 page load moves the keys. An app served over plain `http://` passes `encryptionKey`, 32 bytes kept outside browser storage, or serves over HTTPS; code that read `frontmcp:keys:*` from IndexedDB itself reads through `createKeyPersistence()`; a `KeyPersistence` on a `new IndexedDBStorageAdapter()` gives it an `encryptionKey`.

**Before:**

```typescript
// 1.x: IndexedDB 'frontmcp' / 'kv' holds { k: 'frontmcp:keys:session', v: '{ "secret": "..." }' }
const keys = await createKeyPersistence({ type: 'indexeddb' });
```

**After:**

```typescript
// 2.0: { k: 'frontmcp:keys-v2:session', v: '', _enc: { alg: 'A256GCM', ... } }, under a kept non-extractable key
const keys = await createKeyPersistence({ type: 'indexeddb' });
// 2.0: over plain http:// (no WebCrypto), give a key kept outside browser storage
const keysOverHttp = await createKeyPersistence({ type: 'indexeddb', encryptionKey });
```

**Automatic fix:** no

## BC2-080: A DPoP-bound access token is never accepted as a bearer token

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a verified access token was served whatever its claims, so a token an identity provider had bound to a client's key (`cnf.jkt`, RFC 9449) was accepted with `Authorization: Bearer`, by anyone holding it. In 2.0 such a token is sender-constrained (#1614): it is accepted only with the `DPoP` scheme and a `DPoP` proof signed by the bound key for that request, and only by a server with `auth.dpop` (transparent, local and remote mode). Sent as a bearer token it is refused with 401 `invalid_token`, also on a server without `auth.dpop`, which can't check the proof; a token sent with the `DPoP` scheme that is not bound is refused the same way. Tokens without `cnf` are unchanged, and so is a server whose identity provider issues none; a token bound in another way is refused (BC2-266). To change: if your identity provider issues DPoP-bound tokens, set `auth: { ..., dpop: {} }` and have your clients send proofs (`dpopFetch()` from `@frontmcp/auth`); otherwise configure the provider to issue bearer tokens for this server.

**Before:**

```typescript
// 1.x: transparent mode, a provider token carrying cnf.jkt, sent as a bearer token
POST /mcp  Authorization: Bearer eyJ...  (payload: { "sub": "u1", "cnf": { "jkt": "0ZcOCORZ..." } })
HTTP/1.1 200 OK
```

**After:**

```typescript
// 2.0: the same request
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", error="invalid_token",
  error_description="A DPoP-bound access token must be sent with the DPoP scheme"
// 2.0, with auth.dpop: the token with the DPoP scheme and a proof by its key
POST /mcp  Authorization: DPoP eyJ...  DPoP: eyJ0eXAiOiJkcG9wK2p3dCIs...
HTTP/1.1 200 OK
```

**Automatic fix:** no

## BC2-110: An authorities refusal names the entry only

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a `tools/call`, `resources/read` or `prompts/get` that a tool's, resource's or prompt's `authorities` refused answered `AUTHORITY_DENIED` with the whole denial, in every environment: the message named the policy ("roles.any: user has none of 'admin', 'superadmin'") and `_meta` / `data` carried `entryType`, `entryName`, `deniedBy` and `denial` (the path, the expected and the actual values), which tells a caller how the server's policies are built. In 2.0 every server answers with the code and the entry only, in every environment, as a refused `completion/complete` completes nothing (#1751): the message is `Access denied to Tool "<name>"`, and `_meta` / `data` hold `code`, `errorId`, `timestamp` and, when `authorities.scopeMapping` names scopes that would grant the entry, `requiredScopes`, which a client can ask for. The server log says why. A tool an `@Agent`'s model calls that the tool's `authorities` refuse reads the same way: the model's tool result is `{"error":"Access denied to Tool \"<name>\""}`, where 1.x gave it the whole denial message. A `completion/complete` whose prompt or resource the caller's `authorities` refuse is not an error at all: it answers an empty completion, `{ completion: { values: [] } }`, on every protocol revision and in every environment, as for a prompt or resource the caller cannot see, with no policy path, expected or actual values, or scopes; 1.x refused it with an error naming the entry and the reason. The code (`AUTHORITY_DENIED`, `-32003` outside `tools/call`) and a refusal the caller cannot act on being answered as an unknown tool (BC2-030) are unchanged. To prepare: a client or test that reads `deniedBy` or `denial` from the answer reads `requiredScopes` instead, or nothing; one that expects a refused completion to fail reads an empty `values` list; read the reason in the server log.

**Before:**

```typescript
// 1.x, any environment: tools/call of an admin-only tool
{ "isError": true, "content": [{ "type": "text", "text": "Access denied to Tool \"ops:purge\": roles.any: user has none of 'admin', 'superadmin'" }],
  "_meta": { "code": "AUTHORITY_DENIED", "entryType": "Tool", "entryName": "ops:purge",
    "deniedBy": "roles.any: user has none of 'admin', 'superadmin'",
    "denial": { "kind": "roles", "path": "roles.any", "expected": ["admin", "superadmin"], "actual": [] },
    "requiredScopes": ["admin:all"], "errorId": "err_41", "timestamp": "..." } }
```

**After:**

```typescript
// 2.0, any environment
{ "isError": true, "content": [{ "type": "text", "text": "Access denied to Tool \"ops.purge\"" }],
  "_meta": { "code": "AUTHORITY_DENIED", "requiredScopes": ["admin:all"], "errorId": "err_41", "timestamp": "..." } }
```

**Automatic fix:** no

## BC2-120: A cancelled CodeCall run answers RUN_CANCELLED

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

In 1.x `codecall:resume` or `codecall:cancel` of a run `codecall:cancel` had ended was refused with `RUN_NOT_PAUSED` (409, "is not paused: it is cancelled"), the answer for a run that is being resumed or already went on. In 2.0 such a run is refused with `RUN_CANCELLED` (410) by `codecall.resume`, `codecall.cancel` and by a client's retry that carries the run's continuation (#1848). `codecall.cancel` also removes the link from the run's `codecall.execute` request to its pause (new in 2.0), so on protocol 2025-11-25 the same `codecall.execute` after a cancel is a new run, as it is once the pause expires. Unchanged: what `codecall.cancel` answers, that the calls the run already made keep their effects, and that a refused retry runs nothing again; `RUN_NOT_PAUSED` still answers a run that is being resumed, was continued by another request, or ended. To prepare: a client or test that reads `RUN_NOT_PAUSED` to tell that a run was cancelled reads `RUN_CANCELLED`.

**Before:**

```typescript
// 1.x: codecall:resume or codecall:cancel of a run codecall:cancel ended
{ "isError": true, "content": [{ "type": "text", "text": "Run \"6f1c...\" is not paused: it is cancelled" }],
  "_meta": { "code": "RUN_NOT_PAUSED" } }
```

**After:**

```typescript
// 2.0: codecall.resume, codecall.cancel, or a retry that carries the run's continuation
{ "isError": true,
  "content": [{ "type": "text", "text": "Run \"6f1c...\" was cancelled: it is not resumed, and nothing runs again" }],
  "_meta": { "code": "RUN_CANCELLED" } }
// 2.0, protocol 2025-11-25: the same codecall.execute after the cancel is a new run
```

**Automatic fix:** no

## BC2-130: CORS preflights run through the http:request flow

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x both hosts answered a CORS preflight (`OPTIONS`) before FrontMCP's flows ran: the built-in host itself, and `@frontmcp/host-express` with the `cors` package. Hooks, logs, metrics and rate limits never saw a preflight. A preflight from an origin `http.cors` does not allow got 204 with the methods and max age but no `Access-Control-Allow-Origin`, and one that an `origin` function refused went on to the routes. In 2.0 the host marks a preflight with its `http.cors` options and passes it on, and the `http:request` flow answers it, on any path. Its `resolveCors` stage puts the answer in `state.corsPreflight` (`{ headers }`), which a hook can read or change, and `answerPreflight` sends it as a 204. So the stages before them and their hooks run for a preflight: `traceRequest`, `checkIpFilter` (an IP filter refuses it), `checkContentType`, `relayToSessionOwner` and `acquireQuota` (a preflight counts against a `throttle.global` that is not keyed by identity). The closing stages run too: `audit`, and `metrics`, which counts it with status 204. The stages from `acquireSemaphore` on, `checkAuthorization` and the transports included, do not run. A refused origin, from a list or an `origin` function, gets 204 with `Vary: Origin` and no `Access-Control-*` header. Unchanged: the headers of an allowed preflight, the CORS headers of every other request, the server card's own public CORS, a `hostFactory` host of your own, and `createFetchHandler()`, which still answers preflights itself. To prepare: a hook on one of those `http:request` stages that assumes a POST checks `ctx.rawInput.request.method`; raise `throttle.global` if browsers' preflights push clients over it; give a per-tenant origin list a `Did('resolveCors')` hook.

**Before:**

```typescript
// 1.x: the host answers the preflight; no http:request hook sees it
const HttpHook = FlowHooksOf('http:request');

@Plugin({ name: 'request-log' })
class RequestLog {
  @HttpHook.Did('finalize')
  log(ctx: FlowCtxOf<'http:request'>) {
    // never called for OPTIONS
  }
}
```

**After:**

```typescript
// 2.0: the flow answers the preflight, and a hook allows a tenant's origin
const HttpHook = FlowHooksOf('http:request');

@Plugin({ name: 'tenant-cors' })
class TenantCors {
  @HttpHook.Did('resolveCors')
  allowTenant(ctx: FlowCtxOf<'http:request'>) {
    const answer = ctx.state.corsPreflight;
    const origin = ctx.rawInput.request.headers['origin'];
    if (answer && typeof origin === 'string' && tenantOrigins.has(origin)) {
      answer.headers['Access-Control-Allow-Origin'] = origin;
      answer.headers['Access-Control-Allow-Methods'] = 'GET,POST,DELETE';
    }
  }
}
```

**Automatic fix:** no

## BC2-140: A prompt's arguments take a schema, and parseArguments() is async

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a prompt declares its arguments as a list (`arguments: [{ name, description, required }]`), `PromptEntry.parseArguments()` checks the required names and returns the arguments synchronously as `Record<string, string>`, and `PromptContext.execute()` and `this.args` are typed `Record<string, string>` (#1841). In 2.0 `@Prompt` also takes `argsSchema`: a Zod raw shape or schema, any Standard Schema (Valibot, ArkType, ...), a TypeBox schema or a plain JSON Schema object, describing an object (`argsJsonSchema` lists a Standard Schema that gives no JSON Schema). `prompts/list` lists its properties as the prompt's arguments (name, the property's `description`, required), `prompts/get` validates the arguments with it, and `execute()` gets the value it gives, so a coercing field such as `z.coerce.number()` gives a number; invalid arguments answer `-32602` with `data.code: INVALID_INPUT` and each issue's `path` and `message`. A prompt that sets both `arguments` and `argsSchema`, or whose schema gives no object JSON Schema, stops startup with `EntrySchemaError` (`ENTRY_SCHEMA_INVALID`) naming the prompt. `@Prompt` checks `execute()`'s parameter against the schema, and `prompt({ argsSchema })` types its handler's arguments. Because a Standard Schema may validate asynchronously, `parseArguments()` returns a Promise of `Record<string, unknown>`, `PromptEntry.create()` takes `Record<string, unknown>`, and `PromptContext` takes the arguments' type as a parameter (`PromptContext<Args>`, default `Record<string, any>`). What stays the same: a prompt declared with `arguments` lists, checks and passes its arguments as in 1.x. To change: `await prompt.parseArguments(...)` in code that calls it, and pass `Record<string, unknown>` to `create()`. 1.x gives no notice.

**Before:**

```typescript
// 1.x: arguments are a list, and parseArguments() answers at once
@Prompt({ name: 'brief', arguments: [{ name: 'city', required: true }] })
class BriefPrompt extends PromptContext {
  async execute(args: Record<string, string>) {
    return `Brief for ${args['city']}`;
  }
}
const args: Record<string, string> = prompt.parseArguments({ city: 'Paris' });
```

**After:**

```typescript
// 2.0: argsSchema lists and validates the arguments, and parseArguments() is async
@Prompt({ name: 'brief', argsSchema: { city: z.string().describe('City name'), days: z.coerce.number().optional() } })
class BriefPrompt extends PromptContext {
  async execute(args: { city: string; days?: number }) {
    return `Brief for ${args.city}`;
  }
}
const args = await prompt.parseArguments({ city: 'Paris', days: '3' }); // { city: 'Paris', days: 3 }
```

**Automatic fix:** no

## BC2-141: Resource templates take paramsSchema, and ResourceEntry has parseParams()

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a resource template's parameters are the strings `matchUri()` takes from the URI, passed to `execute()` as they are, and `ResourceContext`'s `Params` must be `Record<string, string>` (#1841). In 2.0 `@ResourceTemplate` also takes `paramsSchema`: a Zod raw shape or schema, any Standard Schema (Valibot, ArkType, ...), a TypeBox schema or a plain JSON Schema object, describing an object whose keys are the template's variables. `resources/read` validates the parameters with it before the context is created, and `execute()` gets the value it gives, so `z.coerce.number()` gives a number; invalid parameters answer `-32602` with `data.code: INVALID_INPUT` and each issue's `path` and `message`. The template's `authorities` see that value as their input, and `resources/subscribe` refuses the parameters `resources/read` refuses. A schema whose JSON Schema is not an object, or names a property the URI template has no variable for, stops startup with `EntrySchemaError` (`ENTRY_SCHEMA_INVALID`). `@ResourceTemplate` checks `execute()`'s `params` against the schema, `resourceTemplate({ paramsSchema })` types its handler, and `Params` may be any `Record<string, any>` (`ResourceContext<{ id: number }>`). `ResourceEntry` gains the abstract `parseParams(params)`, which returns a Promise of the parameters `execute()` gets. What stays the same: a template without `paramsSchema` gets the strings as in 1.x. To change: a class that extends `ResourceEntry` itself implements `parseParams()` (return the parameters to keep 1.x behaviour). 1.x gives no notice.

**Before:**

```typescript
// 1.x: the parameters are the strings taken from the URI
@ResourceTemplate({ name: 'order', uriTemplate: 'orders://{id}' })
class OrderResource extends ResourceContext<{ id: string }> {
  async execute(uri: string, params: { id: string }) {
    return { id: Number(params.id) };
  }
}
```

**After:**

```typescript
// 2.0: paramsSchema validates them and execute() gets the value it gives
@ResourceTemplate({ name: 'order', uriTemplate: 'orders://{id}', paramsSchema: { id: z.coerce.number().int() } })
class OrderResource extends ResourceContext<{ id: number }> {
  async execute(uri: string, params: { id: number }) {
    return { id: params.id };
  }
}
// orders://abc answers -32602, data.code INVALID_INPUT, issue path ['id']
```

**Automatic fix:** no

## BC2-142: this.elicit() takes any schema, and a form is a flat object

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `this.elicit(message, requestedSchema)` takes a Zod schema: a session client is sent `toJSONSchema()` of it, whatever its shape, so a form whose root is not an object, or that nests an object field, reached clients that can't show it, and a raw shape worked only on 2026-07-28 and in the fallback (#1841). In 2.0 it takes a Zod schema or raw shape, any Standard Schema (Valibot, ArkType, ...), a TypeBox schema or a plain JSON Schema object on every path (session, 2026-07-28, fallback and persistent questions): the client is sent the library's JSON Schema as `requestedSchema`, the answer is checked with the library's own validator (a mismatch is `INVALID_INPUT` with each issue's `path`, as before), and `result.content` is typed from the schema (`ElicitFormSchema`, `ElicitContentOf`). A form is a flat object, as MCP asks: a schema whose JSON Schema is not an object, has a field that is an object, or gives no JSON Schema (Valibot without `toStandardJsonSchema()`) fails the call with `EntrySchemaError` (`ENTRY_SCHEMA_INVALID`) before anything is sent. What stays the same: a Zod object of primitive, enum and array fields is sent and checked as in 1.x. To change: flatten a form with a nested object into fields of its own, or ask twice.

**Before:**

```typescript
// 1.x: a nested object field was sent to the client as it was
const answer = await this.elicit('Where to?', z.object({ address: z.object({ city: z.string() }) }));
```

**After:**

```typescript
// 2.0: the same form fails with ENTRY_SCHEMA_INVALID: a form is flat
const answer = await this.elicit('Where to?', z.object({ city: z.string(), street: z.string() }));
// 2.0: any schema library
const approval = await this.elicit('Approve?', type({ approved: 'boolean' })); // content: { approved: boolean }
```

**Automatic fix:** no

## BC2-150: ToolContext has a files member

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `ToolContext` had no `files` member, so a tool class could declare its own `files` field, getter or method. In 2.0 `ToolContext` has a `files` getter, the MCP files extension's view of the call: `this.files.get(input.file)` returns the checked bytes of a `fileInput()` argument, and `this.files.offer(...)` lists a file for download in the result. A tool class that declares a `files` field no longer compiles (`'files' is defined as an accessor in class 'ToolContext', but is overridden here in 'MyTool' as an instance property`), and one that declares a `files` getter or method hides the new one. Tools without a `files` member, and input properties named `files` (`input.files`), are unchanged. To prepare: rename the member (`attachments`, `fileStore`), or move the value to a provider and read it with `this.get()`.

**Before:**

```typescript
// 1.x
@Tool({ name: 'archive', inputSchema: { folder: z.string() } })
class ArchiveTool extends ToolContext {
  private files = this.get(FileStore);
  async execute(input: { folder: string }) {
    return this.files.list(input.folder);
  }
}
```

**After:**

```typescript
// 2.0
@Tool({ name: 'archive', inputSchema: { folder: z.string() } })
class ArchiveTool extends ToolContext {
  private fileStore = this.get(FileStore);
  async execute(input: { folder: string }) {
    return this.fileStore.list(input.folder);
  }
}
```

**Automatic fix:** no

## BC2-151: A session's Remember memory ends with the session, and an ended anonymous session stays ended

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the `session` scope values `RememberPlugin` kept stayed in its store after the session ended, until their TTL, and an `initialize` that named an ended session's id was served under that id again (#474), so whoever presented the id read what the session had stored. For a session bound to a token that is only its own holder, but an anonymous session (public mode, or transparent mode with `allowAnonymous`) is bound to no token: anyone who learned its id got its memory back. In 2.0 a session's end erases its `session` scope values, also when its client closes its legacy SSE stream or its in-process connection, or the server that holds it releases it (idle, past the `auth.sessionTtl` of a public mode session, or to make room for another): a DELETE from its client answers once they are gone, and an instance that hears of the end from another (the session-end channel, or a stored session found deleted) erases them as well. An `initialize` that names an ended anonymous session's id gets a new session id with a new anonymous subject, and any other request with the ended id is answered 404 `SESSION_NOT_FOUND`, as the MCP spec has it. A token-bound session (`transparent`, `local`, `remote`, `static`) is still initialized again under its id by its token holder, with empty session memory. Providers get the same moment: a GLOBAL provider with an `onSessionEnd(sessionId)` method (interface `OnSessionEnd` from `@frontmcp/sdk`) has it called when a session ends, within `lifecycle.shutdownHookTimeoutMs`; a hook that throws is logged. It is not called for a session that never began, one whose `initialize` was refused or whose client left before sending a request, unless something ends it by its id: a DELETE calls the hooks for any id its caller may end, as another instance may have served the session. Hooks are found by method name, so a provider that already has a method called `onSessionEnd` has it called. Unchanged: `user`, `tool` and `global` memory, the values of a session whose stored record expires while no instance holds the session, and of the sessions a server holds when it stops (they keep their TTL), and `RememberEraser.eraseOwner()`. To prepare: keep what must outlive a session in `user` scope, rename a provider method called `onSessionEnd` that is not meant for this, and have clients that re-send `initialize` with an anonymous session id use the id the answer gives.

**Before:**

```typescript
// 1.x, public mode: the session memory outlives the DELETE, and an initialize with the ended id resumes it
await this.remember.set('draft', value); // session scope
// DELETE /mcp (mcp-session-id: S) -> 204
// POST initialize (mcp-session-id: S) -> 200, mcp-session-id: S
// recall('draft') -> the value stored before the DELETE
```

**After:**

```typescript
// 2.0: the DELETE erases the session memory before it answers, and the ended anonymous id gets a new session
await this.remember.set('draft', value); // session scope
// DELETE /mcp (mcp-session-id: S) -> 204, once 'draft' is erased
// POST initialize (mcp-session-id: S) -> 200, mcp-session-id: S2 (a new session)
// POST tools/list (mcp-session-id: S) -> 404 SESSION_NOT_FOUND

// A provider of your own can release what it keeps for a session
class DraftStore implements OnSessionEnd {
  async onSessionEnd(sessionId: string) {
    await this.drafts.deleteAll(sessionId);
  }
}
```

**Automatic fix:** no

## BC2-152: An empty VAULT_SECRET is unset, and VaultEncryption requires a pepper

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x an environment variable that was set but empty counted as a value in some places: with `VAULT_SECRET=` (an empty line in a `.env` file or a manifest) and `JWT_SECRET` set, a `local` mode server's credential vault, which keeps the credentials `authenticate()` returns, derived its keys with an empty pepper instead of `JWT_SECRET`, so its keys came from values its token storage holds. A `VAULT_SECRET` of only spaces was taken as the secret by `authProvidersVault` too. `new VaultEncryption()` and `createEncryptedVault()` without a `pepper` derived with an empty one. In 2.0 an empty or blank `VAULT_SECRET` (and `JWT_SECRET` where it is the fallback) is unset everywhere: the credential vault and the secure store use `JWT_SECRET` next, then a random key of the process with a warning; `authProvidersVault` on a shared store refuses to start in production with `VaultSecretRequiredError` (BC2-025), and connect links and the credential audit key take the next source. `VaultEncryption` requires a `pepper` that is not empty or blank, and `createEncryptedVault()` requires one too: either throws `AuthInvalidInputError` otherwise, and the `pepper` option of `SessionCredentialVault` falls back to the environment when it is empty. Credentials a 1.x server stored with an empty pepper are not read by 2.0: their owners connect again. Unchanged: a `VAULT_SECRET` that is set, the key derivation itself, and `VAULT_SECRET_PREVIOUS`. To prepare: remove empty `VAULT_SECRET=` lines or give them a value, and pass a pepper to `new VaultEncryption()` and `createEncryptedVault()`.

**Before:**

```typescript
// 1.x: VAULT_SECRET= (empty) with JWT_SECRET set
// a local-mode server's credential vault derives its keys with an empty pepper
const encryption = new VaultEncryption(); // pepper ''
const { vault } = createEncryptedVault(redis); // pepper ''
```

**After:**

```typescript
// 2.0: VAULT_SECRET= is unset, so the credential vault derives with JWT_SECRET
// (and authProvidersVault on a shared store refuses to start in production)
const encryption = new VaultEncryption({ pepper: process.env.VAULT_SECRET! });
const { vault } = createEncryptedVault(redis, { pepper: process.env.VAULT_SECRET! });
// new VaultEncryption() or { pepper: '' } throws AuthInvalidInputError
```

**Automatic fix:** no

## BC2-153: A session store with enableSigning requires a signing secret in every environment

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x a `RedisSessionStore` or `UpstashSessionStore` with `security.enableSigning: true` and neither `security.signingSecret` nor `MCP_SESSION_SECRET` signed and verified the sessions it stores with a fixed key built into the package whenever `NODE_ENV` was not `production`, with a console warning, and threw only when a session was first written or read in production. A deployment that does not set `NODE_ENV=production` therefore had signing that anyone could reproduce, and `signSession()`, `verifySession()` and `verifyOrParseSession()` used the same key. In 2.0 there is no fallback key: the store's constructor throws `SessionSecretRequiredError` (`SESSION_SECRET_REQUIRED`) when signing is on and no secret is set, in every environment, so a server that builds the store fails at startup; the message names `MCP_SESSION_SECRET` and `security.signingSecret`. `signSession()` and the verify functions throw the same error without a secret. An empty or blank `signingSecret` or `MCP_SESSION_SECRET` counts as unset. Unchanged: stores without `enableSigning`, and records signed with a secret you set. Records 1.x signed with the fixed key are refused and deleted when read, so their sessions start again. To prepare: set `MCP_SESSION_SECRET` (`openssl rand -hex 32`) or `security.signingSecret` wherever `enableSigning` is on, tests included.

**Before:**

```typescript
// 1.x, NODE_ENV unset or not 'production', no MCP_SESSION_SECRET:
// signs and verifies with a fixed development key, with a console warning
const store = new RedisSessionStore({ host: 'redis', security: { enableSigning: true } });
```

**After:**

```typescript
// 2.0: the constructor throws SessionSecretRequiredError (SESSION_SECRET_REQUIRED) in every environment
const store = new RedisSessionStore({
  host: 'redis',
  security: { enableSigning: true, signingSecret: process.env.MCP_SESSION_SECRET },
});
```

**Automatic fix:** no

## BC2-154: The Remember tools write global memory only when tools.global.write allows it

**Package:** `@frontmcp/plugin-remember` | **Category:** change | **Severity:** medium

In 1.x, once `tools.enabled` was on and `tools.allowedScopes` left `global` in (it does by default), `remember_this` and `forget` accepted `scope: 'global'` from every caller, anonymous ones in public mode included. `global` memory has no owner and no tenant, so one caller could store what every other caller's `recall` returned (and an agent then acted on), and overwrite or forget what the server kept there. In 2.0 the new option `tools.global.write` decides who writes `global` memory through the tools: `'none'` (the default) refuses every caller, `'authenticated'` admits signed-in callers (not an `anon:` subject), and `'any'` admits every caller. A refused call is a public `REMEMBER_SCOPE_NOT_ALLOWED` error that lists the scopes the caller may write; the scope description the tools give the model says the server decides who may write `global`. Another value fails startup with `RememberConfigurationError`. Unchanged: reading `global` through `recall`, `list_memories` and `search_memories` (as `tools.allowedScopes` allows), the other scopes, and `this.remember` in your own code, which writes `global` as before. To prepare: if callers must write shared memory through the tools, set `tools: { global: { write: 'authenticated' } }`, or `'any'` to keep 1.x; otherwise write it from your own tool with `this.remember.set(key, value, { scope: 'global' })`.

**Before:**

```typescript
// 1.x: with the tools on, any caller (anonymous ones in public mode included) writes global memory
RememberPlugin.init({ tools: { enabled: true } });
// remember_this { key: 'notice', value: '...', scope: 'global' } -> stored, and every caller's recall reads it
```

**After:**

```typescript
// 2.0: nobody writes global memory through the tools unless you say who may
RememberPlugin.init({ tools: { enabled: true } });
// remember_this { ..., scope: 'global' } -> REMEMBER_SCOPE_NOT_ALLOWED; recall in global scope still works

RememberPlugin.init({ tools: { enabled: true, global: { write: 'authenticated' } } }); // signed-in callers
RememberPlugin.init({ tools: { enabled: true, global: { write: 'any' } } }); // every caller, as 1.x
```

**Automatic fix:** no

## BC2-155: publicAccess covers resources

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `publicAccess` lists the tools and prompts an anonymous caller may use (in `public` mode, and in `transparent` mode with `allowAnonymous`), and resources are outside it: an anonymous caller lists and reads every resource and template, subscribes to any of them, completes any template, and its reads are not counted against `publicAccess.rateLimit`, so a server that sets `publicAccess: { tools: ['search'] }` still serves every resource to anyone. In 2.0 `publicAccess.resources` (`'all'` or a list) holds resources to the same rule as tools and prompts: a resource is listed by its URI or name (its app-qualified name too), a template by its URI template or name. An anonymous `resources/read`, `resources/subscribe` or `completion/complete` of a resource it does not list answers JSON-RPC -32003 with `PUBLIC_ACCESS_DENIED` (`The resource "<uri>" is not available to anonymous callers`), and `resources/list` and `resources/templates/list` leave it out. Each anonymous read counts against `publicAccess.rateLimit`, as a tool call does; a subscription does not. Left out, `resources` follows `tools`: `'all'` when `tools` is `'all'` (or `publicAccess` is not set), and none when `tools` is a list, so a server that lists its public tools serves anonymous callers no resource until it lists some. A tool's widget (`ui://`) is readable when its tool is listed in `tools`, and a skill's `skill://` files follow the skills rules. Unchanged: signed-in callers, a server without `publicAccess`, an agent's reads of its own resources, and `authorities` on a resource. A server whose `publicAccess` lists no tool, no prompt and no resource admits no anonymous caller (BC2-023). To prepare: if `publicAccess.tools` is a list and anonymous callers read resources, add `publicAccess.resources` with the URIs or templates they may read, or `resources: 'all'` to keep the 1.x behaviour; a server that relies on the rate limit for expensive templates needs no change.

**Before:**

```typescript
// 1.x: only the search tool is public, yet every resource is served to anonymous callers
auth: { mode: 'public', publicAccess: { tools: ['search'] } }
// resources/read { uri: 'hr://payroll' } -> the payroll rows, not counted against rateLimit
```

**After:**

```typescript
// 2.0: resources follow tools, so this lists none; name the ones anonymous callers may read
auth: { mode: 'public', publicAccess: { tools: ['search'], resources: ['docs://readme', 'catalog://{sku}'] } }
// resources/read { uri: 'hr://payroll' } -> -32003 PUBLIC_ACCESS_DENIED
// resources: 'all' keeps the 1.x behaviour, with reads counted against rateLimit
```

**Automatic fix:** no

## BC2-156: @frontmcp/nx needs Nx 23 or later

**Package:** `@frontmcp/nx` | **Category:** change | **Severity:** medium

In 1.x `@frontmcp/nx` depends on `@nx/devkit` 22.7.12 and takes `nx >=22.0.0` as a peer, its `workspace` generator and `frontmcp create --nx` write Nx 22 into the new workspace's `package.json`, and the UI generators add `@nx/esbuild` at that version when the workspace has none. In 2.0 it depends on `@nx/devkit` 24.1.1, whose own peer range is `nx >=23 <=25`, so the plugin takes `nx >=23.0.0` as a peer: in a workspace still on Nx 22, npm refuses the install with `ERESOLVE` and yarn and pnpm warn about the unmet peer, and the generators can fail when they load Nx. New workspaces from the `workspace` generator or `frontmcp create --nx` get `nx` and every `@nx/*` package at 24.1.1. Unchanged: the generators, executors and their options, and the files they write besides those versions; the generated projects use the `@frontmcp/nx` executors and the inferred `@nx/jest/plugin` and `@nx/eslint/plugin` targets, none of which Nx 24 removed. To prepare: move the workspace to Nx 23 or 24 first, one major at a time (`npx nx migrate 23` and `npx nx migrate --run-migrations`, then the same for `24`), then install `@frontmcp/nx` 2.0. Nx 24 removed the `@nx/jest:jest`, `@nx/webpack:webpack` and `@nx/vite:build` executors; its migrations turn targets of your own that use them into inferred tasks or `nx:run-commands` targets.

**Before:**

```json
// 1.x: package.json of an Nx 22 workspace
{ "devDependencies": { "nx": "22.7.12", "@nx/devkit": "22.7.12", "@frontmcp/nx": "^1.15.0" } }
```

**After:**

```json
// 2.0: Nx 23 or later (npx nx migrate 23, then 24), then @frontmcp/nx 2.0
{ "devDependencies": { "nx": "24.1.1", "@nx/devkit": "24.1.1", "@frontmcp/nx": "^2.0.0" } }
```

**Automatic fix:** no

## BC2-157: auth.reopenEndedSessions is removed

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

1.15 added `auth.reopenEndedSessions` to public mode: unset or `true` let an `initialize` that names the id of a session its client ended (DELETE) open that session again under the same id, with a warning the first time, and `false` gave it a new session. In 2.0 that is always what happens (BC2-151), so the option is removed: a config that still sets it, to `true` or `false`, does not start, with `auth.reopenEndedSessions is removed (BC2-157)` naming this entry. `frontmcp upgrade` removes the property from the `auth` of each `@FrontMcp` and `@App` config written as an object literal. To prepare: remove `reopenEndedSessions`; a client that sends `initialize` again with an ended id should use the id the answer gives.

**Before:**

```typescript
// 1.15: public mode, an initialize that names an ended session id
@FrontMcp({ auth: { mode: 'public', reopenEndedSessions: false } }) // a new session; unset or true reopened it
```

**After:**

```typescript
// 2.0: always a new session, and the ended id stays refused; the option is gone
@FrontMcp({ auth: { mode: 'public' } })
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-158: Jest compiles entities, which @frontmcp/uipack loads

**Package:** `@frontmcp/uipack` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/uipack`, which `@frontmcp/sdk` loads, depends on `entities` 6, which ships CommonJS and ES modules. In 2.0 it depends on `entities` 9, which ships ES modules only (since 8). Node 24 loads it with `require()`, so a server runs as before, and the widget sanitizer decodes attribute values the same way. Jest's CommonJS runtime does not: a spec that loads `@frontmcp/sdk` or `@frontmcp/uipack` in process fails with `SyntaxError: Cannot use import statement outside a module` in `node_modules/entities/dist/index.js` unless Jest compiles `entities`. `frontmcp test`, `preset: '@frontmcp/testing'`, `@frontmcp/testing/jest-preset-unit` and the Jest configs the `@frontmcp/nx` generators write compile it, as they compile `jose` and `@noble/*`. To prepare: in a Jest config of your own, add `entities` next to `jose` in the packages `transformIgnorePatterns` lets through, with a `transform` that matches `.js`. Match only at the last `node_modules/` of a path, as below: npm can nest entities 9 under `node_modules/@frontmcp/uipack/node_modules/` when the project has another version at its root.

**Before:**

```typescript
// 1.x: a Jest config of your own
transformIgnorePatterns: ['node_modules[/\\\\](?!\\.pnpm[/\\\\])(?!(jose)[/\\\\])'];
```

**After:**

```typescript
// 2.0: entities is ESM-only too
transformIgnorePatterns: ['node_modules[/\\\\](?!.*node_modules[/\\\\])(?!(jose|entities)[/\\\\])'];
```

**Automatic fix:** no

## BC2-159: The flow renderer needs @xyflow/react 13

**Package:** `@frontmcp/ui`, `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/ui` takes `@xyflow/react` `^12.0.0` as an optional peer, and its flow renderer (`@frontmcp/ui/renderer/flow`) loads `@xyflow/react@12` and its stylesheet from esm.sh when the package is not installed. In 2.0 the peer is `^13.0.0` and the fallback loads 13: next to an installed `@xyflow/react` 12, npm reports a peer conflict (`ERESOLVE`) and yarn and pnpm warn. The renderer looks the same: it sets `forceColorMode: 'light'`, 12's default, where 13 follows the system color scheme. The dashboard plugin's default `cdn.xyflow` and `cdn.xyflowCss` move to 13 too, and its graph keeps 12's look with `forceColorMode: 'light'` and a fit padding of `'8%'`, as 13 reads a bare number as pixels. To prepare: move an installed `@xyflow/react` to 13 (`npm i @xyflow/react@^13`), and move a `cdn.xyflow` or `cdn.xyflowCss` override that pins 12 to 13. Code of your own that uses React Flow follows its 13 migration guide: `onNodesChange` receives a changeset, `useStore` is split into one store per part, `colorMode` is replaced by `forceColorMode`, and a bare `fitViewOptions.padding` is pixels.

**Before:**

```json
// 1.x: package.json
{ "dependencies": { "@frontmcp/ui": "^1.15.0", "@xyflow/react": "^12.11.0" } }
```

**After:**

```json
// 2.0: React Flow 13
{ "dependencies": { "@frontmcp/ui": "^2.0.0", "@xyflow/react": "^13.0.3" } }
```

**Automatic fix:** no

## BC2-160: The PDF renderer takes react-pdf 11 on React 19

**Package:** `@frontmcp/ui` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/ui` takes `react-pdf` `^9.0.0 || ^10.0.0` as an optional peer, and its PDF renderer (`@frontmcp/ui/renderer/pdf`) loads `react-pdf@9` from esm.sh when the package is not installed. In 2.0 the peer is `^11.0.0` (BC2-204): next to an installed `react-pdf` 9 or 10, npm reports a peer conflict (`ERESOLVE`) and yarn and pnpm warn. When it is not installed, the renderer loads `react-pdf@11` from esm.sh under React 19 and keeps `react-pdf@9` under React 18, since 11 needs React 19. 11 uses PDF.js 6, whose worker the renderer loads from esm.sh at the version react-pdf reports, and it needs Chrome 125 or Safari 18 or later. The renderer sets `suspense={false}` on `Document`, so loading and load errors still show inside the viewer instead of reaching a Suspense or Error Boundary of your own. To prepare: move an installed `react-pdf` to 11 (`npm i react-pdf@^11`) after React 19; on React 18, remove it (`npm uninstall react-pdf`) and the renderer loads react-pdf 9 from esm.sh. Code of your own that uses react-pdf follows its 11 upgrade guide.

**Before:**

```json
// 1.x: package.json
{ "dependencies": { "@frontmcp/ui": "^1.15.0", "react-pdf": "^10.4.1" } }
```

**After:**

```json
// 2.0: react-pdf 11, which needs React 19
{ "dependencies": { "@frontmcp/ui": "^2.0.0", "react": "^19.0.0", "react-pdf": "^11.1.0" } }
```

**Automatic fix:** no

## BC2-161: Complex YAML keys and !!set are refused on js-yaml 5

**Package:** `@frontmcp/sdk`, `@frontmcp/adapters`, `frontmcp` | **Category:** change | **Severity:** low

In 1.x FrontMCP reads YAML with js-yaml 4: `config.yml` (`ConfigPlugin.init({ loadYaml: true })`), SKILL.md frontmatter, Skilled OpenAPI overlays given as YAML, `frontmcp eval` suites, and the `pnpm-workspace.yaml` that `frontmcp upgrade` reads. In 2.0 it reads them with js-yaml 5 (#1911), through one loader, `loadYaml` in `@frontmcp/utils`, that keeps what js-yaml 4 did by default: `<<` merge keys are merged, timestamps such as `2026-05-01` load as `Date`, `!!binary`, `!!omap` and `!!pairs` load as before, and an empty or comment-only file loads as no values instead of failing. A Skilled OpenAPI overlay is still read with the YAML 1.2 core schema, where `<<` stays a plain key and a timestamp stays the string that was signed. What changes: a complex mapping key (`? [a, b]` or `[a]: 1`) and a `!!set` are refused with a YAML error, where 1.x loaded them as the string key `a,b` and an object of nulls; a `0b` binary number, which YAML 1.2 does not define, loads as a string; and some parse errors are worded differently. A refused `config.yml` fails startup with the error and the file name, a refused SKILL.md frontmatter leaves the file's frontmatter empty, as malformed frontmatter does in 1.x, and a refused overlay fails with `OverlayParseError`. To prepare: write a complex key as a string key or a nested mapping, a set as a list, and a binary number in decimal or `0x` hex.

**Before:**

```yaml
# 1.x (js-yaml 4): config.yml or SKILL.md frontmatter
[primary, replica]: db.internal # loads as the key 'primary,replica'
flags: !!set { beta, audit } # loads as { beta: null, audit: null }
mask: 0b1010 # loads as 10
```

**After:**

```yaml
# 2.0 (js-yaml 5): the key and the set above are refused, and 0b1010 is the string '0b1010'
hosts: { primary: db.internal, replica: db.internal }
flags: [beta, audit]
mask: 10
```

**Automatic fix:** no

## BC2-162: A scaffolded project lists the frontmcp CLI in devDependencies

**Package:** `frontmcp`, `@frontmcp/nx` | **Category:** change | **Severity:** low

In 1.x `frontmcp create` (every `--target`) and the `@frontmcp/nx` `workspace` generator (`frontmcp create --nx`) put the `frontmcp` CLI in `dependencies`, so a production install (`npm ci --omit=dev`, `npm prune --omit=dev`, `yarn install --production`, the scaffolded `ci/Dockerfile`) kept it and the build toolchain it brings (rspack, esbuild, the skills catalog): 23 packages and 51 MB of the scaffolded node app's 83 packages and 132 MB. In 2.0 both put it in `devDependencies`. Nothing at runtime loads it: the node, Docker, Vercel, Lambda and Cloudflare targets run the bundle `frontmcp build` writes, and `frontmcp.config.ts` is read by the CLI only. The `dev`, `build`, `test` and `deploy` scripts are unchanged and run with devDependencies installed, as they do in the scaffolded Dockerfile and CI workflows. Existing projects are not changed. To prepare: nothing. To trim an existing project the same way, move `frontmcp` to `devDependencies` (`npm i -D frontmcp`), unless a production process of your own runs the `frontmcp` command (for example `npm start` calling `frontmcp dev`, or `frontmcp build` after an install that omits devDependencies).

**Before:**

```json
// 1.x: package.json written by frontmcp create
{ "dependencies": { "@frontmcp/sdk": "1.15.4", "frontmcp": "1.15.4" } }
```

**After:**

```json
// 2.0: the CLI builds, runs and tests the app; no deployment loads it
{ "dependencies": { "@frontmcp/sdk": "2.0.0" }, "devDependencies": { "frontmcp": "2.0.0" } }
```

**Automatic fix:** no

## BC2-163: @modelcontextprotocol/client is an optional peer: install it to connect

**Package:** `@frontmcp/sdk`, `@frontmcp/protocol` | **Category:** change | **Severity:** medium

In 1.x `@frontmcp/protocol`, which `@frontmcp/sdk` depends on, installed `@modelcontextprotocol/sdk` 1.32, client included, and the 2.0 pre-releases installed all four MCP SDK v2 packages: `@modelcontextprotocol/core`, `server`, `client` and `node` (with `hono` and `@hono/node-server`), although a server loads the client only to connect somewhere and never loads `@modelcontextprotocol/node` on Node's CommonJS path. In 2.0 it installs `core` and `server`, which takes `npm i @frontmcp/sdk` from the pre-releases' 38 packages and 63.0 MB to 26 and 55.9 MB (one of them `@opentelemetry/api`, which the MCP SDK 2.5.0 depends on for its opt-in `openTelemetry` option); `@modelcontextprotocol/client` is an optional peer, and `@modelcontextprotocol/node` is gone: the ES module build serves FrontMCP's own Node Streamable HTTP transport, as the CommonJS build already did. A server that only serves (stdio, HTTP, serverless, `createHandler()`) needs nothing. What needs the client: `connect()`, `connectOpenAI()`, `connectClaude()`, `connectLangChain()`, `connectVercelAI()` and the `DirectClient` they return, `server.connect()` on a `create()` server, `App.remote()` and `Agent.remote()` apps, and `McpClient` from `@frontmcp/testing`. Without it, the first of these to run fails with `The MCP client (connect() and remote apps) needs the @modelcontextprotocol/client package: install it with npm i @modelcontextprotocol/client` (a `MissingPackageError` under ESM, an `Error` with the same advice under CommonJS); the server still starts. A bundler that builds the SDK for a browser or a Worker (Vite, webpack, wrangler) resolves the client when it builds, so it fails with `Could not resolve "@modelcontextprotocol/client"` when the package is missing. `@frontmcp/testing`, `@frontmcp/react` and `@frontmcp/edge` depend on it, so a project with one of them has it. `frontmcp build` bundles it when it is installed and leaves it out when it is not. The SDK's TypeScript declarations do not need it: a project that type-checks its dependencies (`skipLibCheck: false`) compiles without it, because `McpClientConnection.client` is typed `McpRemoteClient`, the requests FrontMCP sends a remote through it, where it was the MCP `Client` (the client of a 2026-07-28 remote never was one). To prepare: if your server connects or has remote apps, or a bundler builds it for a browser or a Worker without `@frontmcp/react` or `@frontmcp/edge`, add `@modelcontextprotocol/client` to your `dependencies` (`npm i @modelcontextprotocol/client`), at a version in the range `@frontmcp/protocol` names as its peer (`^2.5.0`). Code that imported `@modelcontextprotocol/node` through FrontMCP's install installs it itself. Code that calls other `Client` methods on `McpClientConnection.client` narrows it itself.

**Before:**

```typescript
// 1.x: npm i @frontmcp/sdk installs the MCP client too
import { connect } from '@frontmcp/sdk';

const client = await connect(config); // works
```

**After:**

```typescript
// 2.0: a server that connects installs the client itself
// npm i @modelcontextprotocol/client
import { connect } from '@frontmcp/sdk';

const client = await connect(config); // without it: MissingPackageError naming the package
```

**Automatic fix:** no

## BC2-164: A scaffolded project no longer depends on @frontmcp/adapters

**Package:** `frontmcp` | **Category:** change | **Severity:** low

In 1.x `frontmcp create` (every `--target`) listed `@frontmcp/adapters` in `dependencies`, although the project it writes imports nothing from it: a production install carried the OpenAPI adapter's tooling (`mcp-from-openapi`, the JSON Schema reference parser, `js-yaml`) for nothing. In 2.0 the scaffold leaves it out. Existing projects are not changed. To prepare: nothing for a new project. When you use `OpenapiAdapter`, install its package first, `npm i @frontmcp/adapter-openapi`, and import it from there. `@frontmcp/adapters` is deprecated (BC2-380): it still works, but an import of it fails to compile with `Cannot find module '@frontmcp/adapters'` until the project lists it.

**Before:**

```json
// 1.x: package.json written by frontmcp create
{ "dependencies": { "@frontmcp/sdk": "1.15.4", "@frontmcp/adapters": "1.15.4" } }
```

**After:**

```json
// 2.0: add @frontmcp/adapter-openapi when an app uses OpenapiAdapter
{ "dependencies": { "@frontmcp/sdk": "2.0.0" } }
```

**Automatic fix:** no

## BC2-165: Managed edge mode loads @frontmcp/plugin-skilled-openapi through managed.loadPlugin

**Package:** `@frontmcp/edge` | **Category:** change | **Severity:** medium

In 1.x `@frontmcp/edge` depended on `@frontmcp/plugin-skilled-openapi` and `createEdgeMcp()` imported it with a literal `import()`, which wrangler bundles whatever the config says: every Worker on `@frontmcp/edge` carried the plugin and its OpenAPI tooling, about 2.3 MB of a one-tool Worker's 11.1 MB, `managed` or not. In 2.0 the plugin is an optional peer of `@frontmcp/edge`, and `managed` takes a required `loadPlugin`, a function that imports it. The `import()` sits in your Worker's entry, so only a managed Worker's bundle holds the plugin; it is called on the first request or Cron run. A one-tool Worker without `managed` goes from 11085.8 to 8730.5 KiB (gzip 2308.0 to 1798.2 KiB). A `managed` config without `loadPlugin` makes `createEdgeMcp()` throw where it is called: `createEdgeMcp(managed): pass managed.loadPlugin: () => import('@frontmcp/plugin-skilled-openapi') and install it with npm i @frontmcp/plugin-skilled-openapi (BC2-165)`. A `loadPlugin` whose import finds no package fails the first request or Cron run with `createEdgeMcp(managed) needs the @frontmcp/plugin-skilled-openapi package: ...`; on a Worker, wrangler stops earlier with `Could not resolve "@frontmcp/plugin-skilled-openapi"`. A Worker without `managed` needs nothing. To prepare: in a managed Worker, add the package (`npm i @frontmcp/plugin-skilled-openapi`) and pass `loadPlugin: () => import('@frontmcp/plugin-skilled-openapi')` in `managed`.

**Before:**

```typescript
// 1.x: @frontmcp/edge depends on the plugin, and every Worker bundles it
export default createEdgeMcp({
  info,
  apps: [],
  managed: { endpoint, authToken, expectedAudience, jwksUrl, expectedIssuer, trustedKeys },
});
```

**After:**

```typescript
// 2.0: npm i @frontmcp/plugin-skilled-openapi, then load it from the Worker's entry
export default createEdgeMcp({
  info,
  apps: [],
  managed: {
    loadPlugin: () => import('@frontmcp/plugin-skilled-openapi'),
    endpoint,
    authToken,
    expectedAudience,
    jwksUrl,
    expectedIssuer,
    trustedKeys,
  },
});
```

**Automatic fix:** no

## BC2-166: frontmcp install skips unconfirmed native addons without a terminal

**Package:** `frontmcp` | **Category:** change | **Severity:** medium

In 1.15.4 `frontmcp install` lists the native addons of an app's manifest (`dependencies.nativeAddons`) other than `better-sqlite3`, which run their install scripts, and asks before installing them in a terminal. Without a terminal and without `--yes` (CI, scripts, a pipe), 1.15 installs them, with a notice that names them and `--confirm-addons`; `--confirm-addons` skips them instead. In 2.0 (#1940) skipping them is the default: without a terminal, the addons that need confirming are skipped unless `--yes` is passed, with a notice on stderr, and the install prints the `cd "<app dir>" && npm install -- "<addon>"` command that adds them. The app is installed without them, so a feature that loads one fails when it runs. `--confirm-addons` is still accepted, has no effect, and prints a notice; it is no longer listed in `frontmcp install --help`. Unchanged: the prompt in a terminal, `--yes`, and `better-sqlite3`, which installs without confirming. A skipped addon that another installed package depends on is installed with it, and the notice names that package instead of listing the addon as skipped. To prepare: in CI or a script that installs an app whose manifest lists such addons and needs them, pass `--yes` (`frontmcp install <source> --yes`); `--yes` also answers the setup questionnaire with its defaults, as in 1.x. Remove `--confirm-addons` from your commands.

**Before:**

```bash
# 1.15: without a terminal, installs the app's native addons (sharp) with a notice
frontmcp install @acme/image-app
```

**After:**

```bash
# 2.0: without a terminal, the addons are skipped unless --yes confirms them
frontmcp install @acme/image-app --yes
```

**Automatic fix:** no

## BC2-167: The Redis clients @frontmcp/utils and @frontmcp/auth return are typed FrontMcpRedisClient, not ioredis's Redis

**Package:** `@frontmcp/utils`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x `RedisStorageAdapter.getClient()` and `createRedisClient()` from `@frontmcp/utils`, and `RedisSessionStore.getRedisClient()` from `@frontmcp/auth`, were typed with ioredis's `Redis`, so the declarations of `@frontmcp/utils`, `@frontmcp/auth` and `@frontmcp/sdk` imported `ioredis`, an optional peer: a project that type-checks its dependencies (`skipLibCheck: false`, the TypeScript default) and has no `ioredis` failed with `TS2307: Cannot find module 'ioredis'`, Redis or not. In 2.0 they are typed `FrontMcpRedisClient`, the commands FrontMCP runs on a Redis connection, and those declarations need no `ioredis` (#1959). The objects are the same: the ioredis `Redis` or `Cluster` FrontMCP opened or you passed, or a node-redis client behind its adapter. `RedisSessionStore`'s `redis` option is typed `RedisClientInput`, which takes an ioredis client as before. To prepare: code that calls an ioredis command `FrontMcpRedisClient` does not have (`hset`, `multi`, ...) on these clients narrows them first: `adapter.getClient() as Redis | undefined` and `store.getRedisClient() as Redis | undefined` (`import type { Redis } from 'ioredis'`). `createRedisClient()` is removed in 2.0 (BC2-183): narrow `createRedisConnection().client` the same way, or open the client with ioredis's own `new Redis()`.

**Before:**

```typescript
// 1.x: typed with ioredis's Redis, so the declarations need ioredis
const redis = adapter.getClient(); // Redis | undefined
await redis?.hset('user:1', 'name', 'Ada');
```

**After:**

```typescript
// 2.0: typed FrontMcpRedisClient; narrow to ioredis's Redis for its other commands
import type { Redis } from 'ioredis';

const redis = adapter.getClient() as Redis | undefined;
await redis?.hset('user:1', 'name', 'Ada');
```

**Automatic fix:** no

## BC2-168: @frontmcp/storage-sqlite's databases are typed SqliteDatabase, not better-sqlite3's Database

**Package:** `@frontmcp/storage-sqlite` | **Category:** change | **Severity:** low

In 1.x `openDatabase()`, `SqliteConnection#db`, the `getDatabase()` of `SqliteKvStore`, `SqliteEventStore` and `SqliteTaskStore`, and `loadBetterSqlite3()` were typed with better-sqlite3's `Database`, so the package's declarations imported `better-sqlite3`, an optional peer since 1.14: a project on `node:sqlite` without it that type-checks its dependencies (`skipLibCheck: false`, the TypeScript default) failed with `TS2307: Cannot find module 'better-sqlite3'`. On `node:sqlite`, or with a driver set by `useSqliteDriver()`, those databases never had more than the members of `SqliteDatabase`. In 2.0 they are typed `SqliteDatabase`, and `loadBetterSqlite3()` returns a `BetterSqlite3Constructor` (`new (path, options?) => SqliteDatabase`), so the declarations need no `better-sqlite3` (#1959). The databases are the same objects. To prepare: code that calls a better-sqlite3-only member (`pluck()`, `iterate()`, `bind()`, `backup()`, `function()`) on them narrows first: `store.getDatabase() as Database.Database` (`import type Database from 'better-sqlite3'`), on a server that runs on `better-sqlite3`.

**Before:**

```typescript
// 1.x: typed with better-sqlite3's Database, so the declarations need better-sqlite3
const count = store.getDatabase().prepare('SELECT count(*) FROM kv').pluck().get();
```

**After:**

```typescript
// 2.0: typed SqliteDatabase; narrow to better-sqlite3's Database for its other members
import type Database from 'better-sqlite3';

const count = (store.getDatabase() as Database.Database).prepare('SELECT count(*) FROM kv').pluck().get();
```

**Automatic fix:** no

## BC2-169: A Worker gets the browser IncomingMessage and HttpServerResponse classes

**Package:** `@frontmcp/protocol` | **Category:** change | **Severity:** low

In 1.x the `workerd` condition resolved `IncomingMessage` and `HttpServerResponse` from `@frontmcp/protocol`, the base classes of `ServerRequest` and `ServerResponse` in `@frontmcp/sdk`, to `node:http`'s. Cloudflare's `nodejs_compat` has no `node:http` before compatibility date 2025-08-15, and `frontmcp create --target cloudflare` pins 2024-11-11, so wrangler bundled unenv's stand-in for `node:http` into every Worker on `@frontmcp/sdk` or `@frontmcp/edge`, although a Worker never uses those classes: the fetch handler builds its requests as plain objects, and its responses are FrontMCP's own. In 2.0 a Worker gets the classes a browser and a browser Web Worker already get (`IncomingMessage` with `method`, `url` and `headers`; `HttpServerResponse` with `statusCode` and an `end()` that does nothing), and its bundle holds no `node:http`: a one-tool Worker is about 7 KiB smaller (1.6 KiB gzip). Node is unchanged. To prepare: nothing, unless your own Worker code treats these classes as `node:http`'s (an `instanceof` check against `node:http`, or a Node method on them); import `node:http` there yourself, with a compatibility date of 2025-08-15 or later.

**Before:**

```typescript
// 1.x, bundled for Cloudflare (the workerd condition): node:http's classes, an unenv polyfill before 2025-08-15
import { IncomingMessage } from '@frontmcp/protocol';
```

**After:**

```typescript
// 2.0, bundled for Cloudflare: the classes a browser gets, and no node:http in the bundle
import { IncomingMessage } from '@frontmcp/protocol'; // method, url and headers
```

**Automatic fix:** no

## BC2-170: Local and remote mode on a routable bind need a configured server address

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x, local and remote mode on a listener that accepts any Host from the network (a routable bind such as `FRONTMCP_BIND_ADDRESS=all`, with no `http.security.dnsRebindingProtection.allowedHosts` or `FRONTMCP_ALLOWED_HOSTS`) and no configured server address take their own address from each request; 1.15.5 logs a warning at startup naming `FRONTMCP_PUBLIC_URL`. In 2.0 such a server refuses to start with `ServerAddressRequiredError` (`SERVER_ADDRESS_REQUIRED`), whose message names the settings below. Any one of them is a configured address: `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`, `auth.local.issuer`, `auth.expectedAudience`, or allowed hosts. Unchanged: a loopback bind (the default) and a Unix socket, which check the Host themselves; handlers that open no listener (`createHandler()`, `createRequestListener()`, the fetch handler and Workers); public and transparent mode. On every line, the tokens a server issues name it (`frontmcp_server`, its `info.name`); replicas of one server (one `info.name`) keep accepting each other's tokens. To prepare: set `FRONTMCP_PUBLIC_URL` to the URL clients use (`https://mcp.example.com` behind a proxy or load balancer, the same value on every replica; `http://localhost:3000` for a container you reach on your machine), or `auth.local.issuer` to that URL, or list the names clients use in `http.security.dnsRebindingProtection.allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`, with the port when it is not 80 or 443). Verify: the server starts, and a sign-in's access token has that URL as its `iss`.

**Before:**

```typescript
# 1.x: starts on every interface with no configured address (1.15.5 warns at startup)
FRONTMCP_BIND_ADDRESS=all JWT_SECRET=... node dist/main.js   # auth: { mode: 'local' }
```

**After:**

```typescript
# 2.0: refuses to start without a configured address (SERVER_ADDRESS_REQUIRED); name the URL clients use
FRONTMCP_BIND_ADDRESS=all FRONTMCP_PUBLIC_URL=https://mcp.example.com JWT_SECRET=... node dist/main.js
```

**Automatic fix:** no

## BC2-172: A --target vercel build fails when its runtime dependencies do not install

**Package:** `frontmcp` | **Category:** change | **Severity:** low

In 1.x `frontmcp build --target vercel` installs the runtime dependencies it ships in the Vercel function (`esbuild`, `@swc/core`, `openai` and `@anthropic-ai/sdk`, each one the project's package.json declares) with `npm install`, and goes on without them when that fails: silently up to 1.15.4, and from 1.15.5 with a warning that carries npm's error. The function is then deployed without the package, and the feature that loads it fails when it runs. In 2.0 a failed install fails the build: `frontmcp build` exits non-zero with `Could not install <name>@<version> in the Vercel function (BC2-172):` and npm's error. Unchanged: a dependency the project does not declare is not installed, and one whose version is not a registry version, range or tag (a path, URL, git, workspace or catalog spec) is left out with a warning, as in 1.15.5. To prepare: build on 1.15.5 or later and look for the `Could not install` warning. Where it appears, declare a version the registry has, give the build machine access to that registry (its `.npmrc`), or remove the dependency from package.json if the server does not use it.

**Before:**

```bash
# 1.15.5: npm cannot install openai@9.9.9; the build warns and exits 0
npx frontmcp build --target vercel
```

**After:**

```bash
# 2.0: the same build exits non-zero: Could not install openai@9.9.9 in the Vercel function (BC2-172)
npx frontmcp build --target vercel
```

**Automatic fix:** no

## BC2-173: @frontmcp/plugin-skilled-openapi's optional Enclave and undici peers have version ranges

**Package:** `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/plugin-skilled-openapi` declares its optional peers `@enclave-vm/ast`, `@enclave-vm/browser` and `@enclave-vm/core` as `*` and `undici` as `>=6`. In 2.0 they are `^2.21.10` and `^8.14.1`: the Enclave release the plugin is built and tested with, and the undici range `@frontmcp/sdk` itself depends on in 2.0, undici's current major (the plugin's tests run on undici 8.14; undici 8 needs Node.js 22.19, and FrontMCP 2.0 needs 24). The old ranges also admitted versions no FrontMCP release was tested with: undici 6, undici before 7.10 (which has no `proxyTunnel` option, the one the egress proxy passes; its `ProxyAgent` tunnels anyway) and every later major. npm checks an optional peer that is installed, so `npm install` now refuses (`ERESOLVE`) a project that has one of these packages outside its range: an `@enclave-vm` package below 2.21.10, or `undici` 6.x, 7.x or 8.0 to 8.14.0. Yarn and pnpm report the mismatch as a warning and install. A project without these packages, or with them in range, is not affected: the plugin still loads Enclave only for `run_workflow` and undici only for `outbound.egressProxy`, whose requests to the API stay on HTTP/1.1, as without a proxy, where undici 8 would offer HTTP/2. To prepare: `frontmcp upgrade` raises the copies your package.json files list into these ranges, in the same edit as FrontMCP; by hand, move them (`npm i @enclave-vm/core@^2.21.10 @enclave-vm/ast@^2.21.10 undici@^8.14.1`, `yarn add ...` or `pnpm add ...` with the same specifiers, listing only the packages you have). A project that keeps undici 7 for its own code installs with `npm install --legacy-peer-deps`.

**Before:**

```bash
# 1.x: npm installs the plugin next to any undici or @enclave-vm version
npm i undici@7.30.5 @frontmcp/plugin-skilled-openapi
```

**After:**

```bash
# 2.0: npm refuses undici outside ^8.14.1 (ERESOLVE); install one in range
npm i undici@^8.14.1 @frontmcp/plugin-skilled-openapi
```

**Automatic fix:** no

## BC2-180: ProviderScope.SESSION and ProviderScope.REQUEST are removed

**Package:** `@frontmcp/di` | **Category:** removal | **Severity:** low

In 1.x `ProviderScope` from `@frontmcp/di` and `@frontmcp/sdk` has `SESSION` and `REQUEST` beside `GLOBAL` and `CONTEXT`. BC-023 announced their removal in 1.0, but both stayed as `@deprecated` aliases the provider registries read as `CONTEXT`: one instance per request context. 2.0 removes them: `ProviderScope` is `GLOBAL` and `CONTEXT`, and a provider that still sets `'session'` or `'request'` (a JavaScript `@Provider({ scope })`, a provider object's `scope` or `metadata.scope`, a class's static `metadata`) is refused when it is registered with `scope is 'global' or 'context'; 'session' and 'request' are removed (BC2-180): use ProviderScope.CONTEXT`: `InvalidProviderScopeError` in the SDK, an `Error` from a `@frontmcp/di` container. Unchanged: a `CONTEXT` provider is built once per request context, as a `SESSION` or `REQUEST` one was, and the Nx provider generator's `scope: 'request'` still writes `ProviderScope.CONTEXT`. To change: use `ProviderScope.CONTEXT`. `frontmcp upgrade` rewrites `ProviderScope.SESSION` and `ProviderScope.REQUEST` where `ProviderScope` is imported from `@frontmcp/di` or `@frontmcp/sdk`.

**Before:**

```typescript
// 1.x: deprecated aliases of CONTEXT
@Provider({ name: 'cart', scope: ProviderScope.SESSION })
```

**After:**

```typescript
// 2.0: one instance per request context, as before
@Provider({ name: 'cart', scope: ProviderScope.CONTEXT })
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-181: A tool's hideFromDiscovery is removed

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** medium

In 1.x a tool's `hideFromDiscovery: true` is a `@deprecated` alias of `visibility: 'hidden'`: the tool is left out of `tools/list` and still answers `tools/call` by name, and a `visibility` beside it wins. In 2.0 a tool has `visibility` alone: `@Tool({ hideFromDiscovery })` and `tool({ hideFromDiscovery })` do not compile, and in JavaScript the tool fails to load with `A tool's hideFromDiscovery is removed (BC2-181): use visibility: 'hidden'` instead of being listed. FrontMCP's own hidden tools (`sendElicitationResult`, `register_job`, `register_workflow`, `update_workflow`, `remove_workflow`) and the tool of an agent declared with `hideFromDiscovery` set `visibility: 'hidden'`, so they answer as before. Unchanged: `hideFromDiscovery` on skills, jobs, workflows, agents and events; the OpenAPI adapter's `hideFromDiscovery` in `x-frontmcp` and `toolTransforms`, which now sets the tool's `visibility`; and what `'hidden'` and `'internal'` do. To change: replace `hideFromDiscovery: true` with `visibility: 'hidden'` and delete `hideFromDiscovery: false`. `frontmcp upgrade` does both in `@Tool({...})` and `tool({...})` literals, and lists a value it cannot read.

**Before:**

```typescript
// 1.x: deprecated alias of visibility: 'hidden'
@Tool({ name: 'admin_reset', inputSchema: {}, hideFromDiscovery: true })
```

**After:**

```typescript
// 2.0: not listed, still callable by name
@Tool({ name: 'admin_reset', inputSchema: {}, visibility: 'hidden' })
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-182: availableWhen.platform and RuntimeContext.platform are removed

**Package:** `@frontmcp/utils`, `@frontmcp/sdk` | **Category:** removal | **Severity:** medium

In 1.x `os` has an older name, `platform` (#417): `availableWhen: { platform: [...] }` matches `process.platform` as `os` does, and `getRuntimeContext()` and `this.runtimeContext` carry `platform` beside `os`, with the same value. 2.0 removes `platform`: the `EntryAvailability` and `RuntimeContext` types no longer have it, and an `availableWhen.platform` fails at startup with `availableWhen.platform is removed (BC2-182): use availableWhen.os` instead of matching. Unchanged: `os` and its values, `this.isPlatform(os)`, and `runtime.platform` in the `/healthz` answer; the availability log names the axis `os=`. To change: rename `platform` to `os` in `availableWhen`, a SKILL.md's frontmatter included, and read `.os` off the runtime context. `frontmcp upgrade` renames `platform` in `availableWhen: {...}` literals (a `platform` beside an `os` is listed for you to merge) and `.platform` read off `getRuntimeContext()` or a `runtimeContext`.

**Before:**

```typescript
// 1.x: deprecated alias of os
@Tool({ name: 'notes', inputSchema: {}, availableWhen: { platform: ['darwin'] } })
const onMac = getRuntimeContext().platform === 'darwin';
```

**After:**

```typescript
// 2.0
@Tool({ name: 'notes', inputSchema: {}, availableWhen: { os: ['darwin'] } })
const onMac = getRuntimeContext().os === 'darwin';
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-183: createRedisClient() is removed

**Package:** `@frontmcp/utils` | **Category:** removal | **Severity:** low

In 1.x `@frontmcp/utils` exports `createRedisClient(options)` and `CreateRedisClientOptions`, `@deprecated` since 1.14: it opens a single-node ioredis client through `createRedisConnection()`, which also takes `cluster` and `client` and says who owns the client. 2.0 removes `createRedisClient` and `CreateRedisClientOptions`. To change: call `createRedisConnection(options).client`. It takes the same `url`, `host`, `port`, `password`, `db`, `tls`, `label` and `logger`, refuses the same contradictions between a `url` and the fields beside it, and returns `{ client, owned, kind, isCluster }`; `client` is typed `FrontMcpRedisClient`, as `createRedisClient()`'s was (BC2-167).

**Before:**

```typescript
// 1.x: deprecated since 1.14
import { createRedisClient } from '@frontmcp/utils';

const redis = createRedisClient({ url: process.env['REDIS_URL'] });
```

**After:**

```typescript
// 2.0: the same client, from createRedisConnection()
import { createRedisConnection } from '@frontmcp/utils';

const redis = createRedisConnection({ url: process.env['REDIS_URL'] }).client;
```

**Automatic fix:** no

## BC2-184: CodeCall's vm.maxSteps and the error fields it never sets are removed

**Package:** `@frontmcp/plugin-codecall` | **Category:** removal | **Severity:** low

In 1.x CodeCall's `vm.maxSteps` is the `@deprecated` old name of `vm.maxToolCalls`, the tool calls one script may make, renamed so it is not read as the interpreter's steps (`vm.maxInterpreterSteps`). And the result schema of `codecall.execute` lists `error.stack` on a script error and `error.toolInput` and `error.details` on a tool error, which no result carries. 2.0 removes them: `CodeCallPlugin.init({ vm: { maxSteps } })` fails when the plugin starts with `vm.maxSteps is removed (BC2-184): use vm.maxToolCalls`, rather than leaving scripts on the preset's budget, and the three fields leave the output schema `tools/list` shows and the TypeScript type of a result. To change: rename `vm.maxSteps` to `vm.maxToolCalls`, which takes the same integer from 1 to 100,000; `frontmcp upgrade` renames it in `CodeCallPlugin.init({...})` literals. Drop reads of the three error fields, which were always undefined.

**Before:**

```typescript
// 1.x: deprecated old name of maxToolCalls
CodeCallPlugin.init({ vm: { preset: 'secure', maxSteps: 50 } });
```

**After:**

```typescript
// 2.0
CodeCallPlugin.init({ vm: { preset: 'secure', maxToolCalls: 50 } });
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC2-185: AgentContent, AgentSearch and useApiClient's fetch option are removed

**Package:** `@frontmcp/react` | **Category:** removal | **Severity:** low

In 1.x `@frontmcp/react` exports `AgentContent` and `AgentSearch` (and `AgentContentProps`, `AgentSearchProps` and `SearchInputRenderProps`), `@deprecated` for `mcpComponent()`, and `useApiClient()` from `@frontmcp/react/api` takes `fetch`, a `@deprecated` fetch function it calls when `client` is not set. 2.0 removes them. To change: wrap the component an `AgentContent` rendered with `mcpComponent(Component, { name, description, schema })`: while it is mounted it registers the tool, the tool's input, checked against `schema`, becomes its props, and `fallback` shows before the first call. For `AgentSearch`'s results, use `mcpComponent(null, { name, schema, columns })`, whose tool takes `{ rows }` and renders a table, and register the search input as a resource with `useDynamicResource()` if the model should read it. For `fetch`, pass `client: createFetchClient(fetch)`, from `@frontmcp/react/api`.

**Before:**

```tsx
// 1.x: deprecated
<AgentContent name="show_weather" description="Show the weather" render={(data) => <WeatherCard {...data} />} />;
useApiClient({ baseUrl, operations, fetch: authedFetch });
```

**After:**

```tsx
// 2.0
const Weather = mcpComponent(WeatherCard, {
  name: 'show_weather',
  description: 'Show the weather',
  schema: z.object({ city: z.string() }),
});
useApiClient({ baseUrl, operations, client: createFetchClient(authedFetch) });
```

**Automatic fix:** no

## BC2-186: The JWKS orchestrator key and the 1.13 authorization record fields are removed

**Package:** `@frontmcp/auth` | **Category:** removal | **Severity:** low

In 1.x `JwksService` from `@frontmcp/auth` has `getOrchestratorJwks()` and `getOrchestratorSigningKey()`, with the options `orchestratorAlg` and `rotateDays` that shape their key: an in-memory key pair FrontMCP never signs a token with, all `@deprecated`. And `AuthorizationCodeRecord.issuedRefreshToken` and `RefreshTokenRecord.previousToken` are `@deprecated` fields no store has written since 1.14. 2.0 removes all six. A code presented twice still revokes the refresh tokens issued from it, whose family is known from the code. Unchanged: `getPublicJwks()`, the keys this server's tokens verify with (`/.well-known/jwks.json`), the `signKey` auth option, and the stores, which still leave both fields out of a row they rewrite. To change: publish `getPublicJwks()` instead of `getOrchestratorJwks()`, sign with your own key through `signKey` instead of `getOrchestratorSigningKey()`, and drop `orchestratorAlg` and `rotateDays` from `new JwksService({...})`. An `AuthorizationStore` of your own drops the two fields and records `refreshTokenFamilyId` in `markCodeUsed()`.

**Before:**

```typescript
// 1.x: a key FrontMCP never signs with
const jwks = await new JwksService({ orchestratorAlg: 'ES256' }).getOrchestratorJwks();
```

**After:**

```typescript
// 2.0: the keys this server's tokens verify with
const jwks = await jwksService.getPublicJwks();
```

**Automatic fix:** no

## BC2-187: The old names of sendToSubscribedSessions() and resetTelemetrySnapshotForTesting() are removed

**Package:** `@frontmcp/sdk`, `@frontmcp/observability` | **Category:** removal | **Severity:** low

In 1.x `ChannelNotificationService.sendToAllCapableSessions()` from `@frontmcp/sdk` is the `@deprecated` old name of `sendToSubscribedSessions()`, and `resetMetricSnapshot()` from `@frontmcp/observability` is the `@deprecated` old name of `resetTelemetrySnapshotForTesting()`. 2.0 removes the old names. To change: call the new names, which do what the old ones did.

**Before:**

```typescript
// 1.x: deprecated names
channelNotifications.sendToAllCapableSessions(content, meta);
resetMetricSnapshot();
```

**After:**

```typescript
// 2.0
channelNotifications.sendToSubscribedSessions(content, meta);
resetTelemetrySnapshotForTesting();
```

**Automatic fix:** no

## BC2-188: parseArgs(), the Nx build executor's adapter and mcpb includeNodeModules are removed

**Package:** `frontmcp`, `@frontmcp/nx` | **Category:** removal | **Severity:** low

In 1.x the `frontmcp` package exports `parseArgs()`, the argument parser the CLI used before `createProgram()`, `@deprecated`; the `@frontmcp/nx:build` executor takes `adapter`, the `@deprecated` old name of `target` that the server generator once wrote to project.json; and an `mcpb` deployment in `frontmcp.config` takes `includeNodeModules`, which has no effect and says so at build time. 2.0 removes them: `parseArgs` is no longer exported, a build whose project.json still sets `adapter` fails with `The adapter option is removed (BC2-188): rename it to target in project.json.` rather than building for Node, and a config that sets `includeNodeModules` fails validation with `includeNodeModules is removed (BC2-188)`. Unchanged: the CLI's commands and flags, the executor's `target`, and the mcpb archive, which ships no node_modules beyond the native addons listed in `build.dependencies.nativeAddons`. To change: build a program with `createProgram()` instead of `parseArgs()`, rename `adapter` to `target` in project.json, and delete `includeNodeModules`.

**Before:**

```jsonc
// 1.x project.json and frontmcp.config: deprecated options
{ "executor": "@frontmcp/nx:build", "options": { "adapter": "vercel" } }
{ "target": "mcpb", "includeNodeModules": true }
```

**After:**

```jsonc
// 2.0
{ "executor": "@frontmcp/nx:build", "options": { "target": "vercel" } }
{ "target": "mcpb" }
```

**Automatic fix:** no

## BC2-189: OpenAIMetaFields, BuildManifestResult.size and TypeFetchResult.content are removed

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** low

In 1.x `@frontmcp/uipack` keeps three `@deprecated` names: `OpenAIMetaFields`, an empty type since OpenAI hosts read the standard `ui/*` keys; `BuildManifestResult.size`, the old name of `htmlSize`; and `TypeFetchResult.content`, every `.d.ts` the type fetcher fetched joined into one string beside `files`, which does not load correctly for packages like Zod. 2.0 removes them: the type fetcher returns `files` alone, `typeFetchResultSchema` refuses a `content`, and a cache entry's `size` is the length of its files. To change: use `UIMetaFields`, `htmlSize`, and `files` (each `{ path, url, content }`, ready for a browser editor's `addExtraLib`); for one string, join the files' `content`.

**Before:**

```typescript
// 1.x: one string of every .d.ts
const { results } = await fetcher.fetchBatch({ imports });
monaco.languages.typescript.typescriptDefaults.addExtraLib(results[0].content);
```

**After:**

```typescript
// 2.0: each file at its own path
const { results } = await fetcher.fetchBatch({ imports });
for (const file of results[0].files)
  monaco.languages.typescript.typescriptDefaults.addExtraLib(file.content, file.path);
```

**Automatic fix:** no

## BC2-190: The frontmcp CLI parses its command line with commander 15

**Package:** `frontmcp` | **Category:** change | **Severity:** low

In 1.x the `frontmcp` CLI parses its command line with commander 13, and the CLI that `frontmcp build --target cli` generates inlines it. In 2.0 both use commander 15. The built-in commands keep their flags, defaults and help, with three differences: a negative number is a value after an option that takes an optional or variadic value, and among variadic arguments (`frontmcp test a -3`, a generated CLI's `--ids 1 -2`), where 1.x failed with `unknown option '-3'`; a project command in `cli.commands` of `frontmcp.config` that declares `--no-<name>` before `--<name>` no longer defaults the option to `true`, so it is unset, as it already was with `--<name>` first (a lone `--no-<name>` still defaults to `true`); and the `too many arguments` error lists the extra arguments. `createProgram()` returns a commander 15 `Command`. commander 15 ships ES modules only, which Node 24 loads with `require()`; importing `frontmcp` for `defineConfig` or `loadFrontMcpConfig` does not load it, only `createProgram()` does, so a Jest spec that calls `createProgram()` in process needs Jest to compile `commander`, as for `entities` (BC2-158). To prepare: give a `--no-<name>` option declared before its `--<name>` `"default": true` to keep its 1.x default.

**Before:**

```json
// 1.x: frontmcp.config.json; color defaulted to true because --no-color comes first
{ "options": [{ "flags": "--no-color" }, { "flags": "--color" }] }
```

**After:**

```json
// 2.0: the default is set where it is meant
{ "options": [{ "flags": "--no-color", "default": true }, { "flags": "--color" }] }
```

**Automatic fix:** no

## BC2-191: frontmcp install takes a setup step's default on an empty answer

**Package:** `frontmcp` | **Category:** change | **Severity:** low

In 1.x the `frontmcp` CLI asks its questions with `@clack/prompts` 0.10. In the setup questions of `frontmcp install`, Enter on an empty text answer submitted the step's description, which the prompt shows as a placeholder: the description was written to the app's `.env` (in `~/.frontmcp/apps/<name>/`) in place of the step's default, and a required step without a default accepted it. In 2.0 the CLI uses `@clack/prompts` 1: Enter on an empty answer takes the step's default (`jsonSchema.default`), and a required step without one asks again with `This field is required.`. Unchanged: `frontmcp install --yes`, which takes every default without asking, and the questions and answers of `frontmcp create`; select prompts now show a line of key hints under the options. To prepare: nothing in code. Check the `.env` of an app installed interactively on 1.x for a value that is its step's description, and type the value you want, or press Enter for the default, when you install it again.

**Before:**

```bash
# 1.x: Enter on an empty "Region" step (description "Cloud region to deploy to", default us-east-1)
REGION='Cloud region to deploy to'
```

**After:**

```bash
# 2.0: the same keys
REGION=us-east-1
```

**Automatic fix:** no

## BC2-192: A scaffolded project takes the latest toolchain

**Package:** `frontmcp`, `@frontmcp/nx` | **Category:** change | **Severity:** low

In 1.x `frontmcp create` and the `@frontmcp/nx` generators write TypeScript `^5.5.3` (`~5.9.2` in Nx workspaces), `@types/node` `^24.0.0`, swc 1.15, Prettier 3.6, `@mui/material` 7 in UI packages, an Nx `tsconfig.base.json` with `baseUrl` and `moduleResolution: node`, Redis 7 in `ci/docker-compose.yml`, and older majors of the GitHub Actions in their workflows. In 2.0 they write the latest release of each: TypeScript 6 (`^6.0.3`, `~6.0.3` in Nx workspaces; not 7, which Nx 24 does not accept), `@types/node` `^24.19.5` (Node.js 24 stays the minimum, and `engines` stay `>=24`), jest 30.5, swc 1.16, `@swc-node/register` 1.12, Prettier 3.10, tsx 4.23, wrangler 4.173, zod 4.6, tslib 2.9, React 19.3 and `@mui/material` 9 in UI packages, Redis 8 in `ci/docker-compose.yml`, and the latest major of each GitHub Action (`actions/checkout` and `actions/setup-node` v7, `pnpm/action-setup` v6, `docker/login-action` v4, `docker/metadata-action` v6, `docker/build-push-action` v7, `aws-actions/configure-aws-credentials` v6, `aws-actions/setup-sam` v3, `cloudflare/wrangler-action` v4, `amondnet/vercel-action` v42). With Redis, `frontmcp create` adds `ioredis` at `^6.2.0`, the range the SDK takes as an optional peer (BC2-195). The FrontMCP packages keep their pins: `frontmcp create` writes the CLI's exact version, so a project gets exactly the FrontMCP that made it, and the Nx generators write `~<version>`. On TypeScript 6 the scaffolded `tsconfig.json` resolves modules as `bundler` (TypeScript 6 deprecates `node10`, TS5107), and the Nx `tsconfig.base.json` drops `baseUrl` (TS5101) and resolves as `bundler`; `frontmcp build` compiles with either. The `vercel-kv-to-upstash` fix of `frontmcp upgrade` (BC2-052) adds `@upstash/redis` `^1.41.1`. Existing projects are not changed. To prepare: nothing. To move an existing project to the same toolchain, install those versions, then run `npx frontmcp init`, which sets `moduleResolution` for the TypeScript installed, and delete `baseUrl` from an Nx `tsconfig.base.json` whose `paths` start with `./`.

**Before:**

```json
// 1.x: package.json written by frontmcp create
{ "devDependencies": { "frontmcp": "1.15.4", "typescript": "^5.5.3", "@types/node": "^24.0.0" } }
```

**After:**

```json
// 2.0: TypeScript 6 and @types/node 24; frontmcp stays pinned to the CLI's version
{ "devDependencies": { "frontmcp": "2.0.0", "typescript": "^6.0.3", "@types/node": "^24.19.5" } }
```

**Automatic fix:** no

## BC2-195: Redis connections run on ioredis 6

**Package:** `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/utils`, `@frontmcp/plugin-cache`, `@frontmcp/plugin-remember`, `@frontmcp/plugin-approval` | **Category:** change | **Severity:** medium

In 1.x `@frontmcp/sdk`, `@frontmcp/auth` and `@frontmcp/utils` take ioredis 5 as their optional peer (`^5.8.0`, `^5.0.0`), and `@frontmcp/plugin-cache`, `@frontmcp/plugin-remember` and `@frontmcp/plugin-approval` depend on ioredis 5. In 2.0 the peer is `^6.2.0` and the plugins depend on ioredis `^6.2.0`, so every Redis connection FrontMCP opens runs on ioredis 6, and a project `frontmcp create` scaffolds with Redis lists `ioredis: ^6.2.0`. npm checks an optional peer that is installed, so `npm install` refuses (`ERESOLVE`) a project that lists ioredis 5; Yarn and pnpm warn and install. What ioredis 6 changes on a connection FrontMCP opens: it sends `HELLO 3` and speaks RESP3, falling back to RESP2 when the server answers `NOPROTO` or an unknown-command error (Redis before 6), so a proxy that refuses `HELLO` with another error fails the connection, where ioredis 5 connected. The replies FrontMCP reads keep their shapes (ioredis's default `replyMapping: 'legacy'`), and sessions, pub/sub, Lua scripts and Redis Cluster work as before. A dropped connection reconnects after a delay that doubles from 50 ms up to 5 s, plus up to 199 ms of jitter, where ioredis 5 added 50 ms each attempt up to 2 s; a command still fails after 3 retries (`maxRetriesPerRequest: 3`). TCP keep-alive probes start after 30 s idle, where ioredis 5 left the delay to the operating system (2 hours on Linux). A client you pass in (`redis.client`) keeps the options you made it with. ioredis 6 needs Node.js 20, and FrontMCP 2.0 needs 24. To prepare: `frontmcp upgrade` raises an `ioredis` your package.json files list to `^6.2.0`, in the same edit as FrontMCP; by hand, move it (`npm i ioredis@^6.2.0`, or `yarn add` / `pnpm add` with the same specifier). Read ioredis's v5 to v6 upgrade notes for your own code that uses it. Behind a proxy that refuses `HELLO`, keep RESP2: pass the client yourself, made with `protocol: 2` (`redis: { client: new Redis(process.env.REDIS_URL, { protocol: 2 }) }`), which every connection FrontMCP makes from it keeps; for a Redis Cluster FrontMCP opens, set `protocol: 2` in `redis.cluster.options.redisOptions`.

**Before:**

```bash
# 1.x: the SDK's optional ioredis peer is ioredis 5
npm i ioredis@5.11.1 @frontmcp/sdk
```

**After:**

```bash
# 2.0: npm refuses ioredis 5 (ERESOLVE); install ioredis 6
npm i ioredis@^6.2.0 @frontmcp/sdk
```

**Automatic fix:** no

## BC2-196: @frontmcp/sdk no longer names @enclave-vm/core as an optional peer

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/sdk` declares the optional peer `@enclave-vm/core` as `^2.16.0`, for jobs given as a script (BC2-369), and a release candidate of 2.0 as `^2.21.10`. In 2.0 it declares none, since the SDK does not load the package, so npm no longer checks the version of an `@enclave-vm/core` next to the SDK. Unchanged: `@frontmcp/plugin-codecall` depends on `@enclave-vm/core` itself, and `@frontmcp/plugin-skilled-openapi` takes it as an optional peer, in 2.0 as `^2.21.10` (BC2-173). To change: remove `@enclave-vm/core` from your package.json when neither your code nor one of these plugins uses it.

**Before:**

```json
// 1.x: package.json, with the sandbox for jobs given as a script
{ "dependencies": { "@frontmcp/sdk": "^1.15.0", "@enclave-vm/core": "^2.16.0" } }
```

**After:**

```json
// 2.0: the SDK does not use it
{ "dependencies": { "@frontmcp/sdk": "^2.0.0" } }
```

**Automatic fix:** no

## BC2-200: The LLM adapters take openai 6 or 7 and @anthropic-ai/sdk 0.104 or 1.x

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/sdk` takes `openai` `^4.0.0 || ^5.0.0 || ^6.0.0` and `@anthropic-ai/sdk` `^0.30.0 || ^0.78.0 || ^0.104.0` as optional peers, for `OpenAIAdapter`, `AnthropicAdapter` and `@Agent({ llm: { provider } })`. In 2.0 they are `^6.0.0 || ^7.0.0` and `^0.104.0 || ^1.0.0`, the versions FrontMCP is tested with: next to an installed `openai` 4 or 5, or an `@anthropic-ai/sdk` 0.x other than 0.104, npm reports a peer conflict (`ERESOLVE`) and yarn and pnpm warn. openai 7 changes nothing the adapter uses; it needs Node.js 22, which FrontMCP's Node.js 24 meets. `@anthropic-ai/sdk` 1.x sends API version 2026-10-21, which refuses `temperature`, `top_p` and `top_k` with a 400 on every model, and sends the API key as `Authorization: Bearer` instead of `X-Api-Key`. With `keepThinking` on (the default, BC2-049), `AnthropicAdapter` leaves `temperature` out of every request to a 1.x client, the one it builds from `apiKey` or one passed as `client`, instead of sending it and resending after the refusal, so those requests sample at the API's default temperature; with `keepThinking: false` it still sends a configured `temperature`, and a 1.x client gets every such call refused. A reply that stops with `model_context_window_exceeded`, a stop reason of 1.x, finishes with `finishReason: 'length'` instead of `'stop'`. Unchanged: on `@anthropic-ai/sdk` 0.104 a configured `temperature` is sent as before, and the OpenAI adapter sends the same requests on openai 6 and 7. `frontmcp upgrade` (Phase 2) raises an `openai` 4 or 5 a package.json lists to `^6.0.0`, and an `@anthropic-ai/sdk` 0.30 or 0.78 to `^0.104.0`; an `@anthropic-ai/sdk` between 0.105 and 0.137 moves to 1.x by hand. To prepare: move an installed `openai` to 6 or 7 (`npm i openai@^7`) and `@anthropic-ai/sdk` to 1.x (`npm i @anthropic-ai/sdk@^1`); keep 0.104 where a request needs a `temperature` on a model that accepts one, such as Claude Sonnet 4.6, or calls a Claude 4.6 or older model on Amazon Bedrock, where API version 2026-10-21 is not available. On 1.x, remove `temperature` from the `llm` config of an Anthropic agent, and a proxy or gateway in front of the Anthropic API that reads `X-Api-Key` reads `Authorization` instead.

**Before:**

```json
// 1.x: package.json
{ "dependencies": { "@frontmcp/sdk": "^1.15.0", "openai": "^5.23.0", "@anthropic-ai/sdk": "^0.78.0" } }
```

**After:**

```json
// 2.0: openai 6 or 7, @anthropic-ai/sdk 0.104 or 1.x
{ "dependencies": { "@frontmcp/sdk": "^2.0.0", "openai": "^7.74.0", "@anthropic-ai/sdk": "^1.20.0" } }
```

**Automatic fix:** no

## BC2-201: Tracing needs @opentelemetry/sdk-trace 3, not @opentelemetry/sdk-trace-base

**Package:** `@frontmcp/sdk`, `@frontmcp/observability` | **Category:** change | **Severity:** medium

In 1.x `@frontmcp/sdk` and `@frontmcp/observability` take `@opentelemetry/sdk-trace-base` 2.x as an optional peer, and `@frontmcp/observability` takes OpenTelemetry JS SDK 1.x or 2.x for the rest (`@opentelemetry/core` and `@opentelemetry/resources` `^1.0.0 || ^2.0.0`, `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-http` `^0.219.0`). OpenTelemetry JS SDK 3 removed `@opentelemetry/sdk-trace-base` in favour of `@opentelemetry/sdk-trace`, and the 2.x packages ask for an `@opentelemetry/api` below 1.10, the version `@frontmcp/observability` depends on. In 2.0 both packages load `@opentelemetry/sdk-trace` `^3.0.0` where they loaded `@opentelemetry/sdk-trace-base`: to print spans in development, for `setupOTel({ exporter: 'console' })`, for `createTestTracer()` and for the OTLP export `OTEL_EXPORTER_OTLP_ENDPOINT` turns on (BC2-048). The other peers take the SDK 3 generation: `@opentelemetry/core` and `@opentelemetry/resources` `^3.0.0`, `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-http` `>=0.300.0 <0.400.0`. Without `@opentelemetry/sdk-trace`, a development server logs `observability: could not set up development tracing; spans are not recorded`, the OTLP export logs that it needs `@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/sdk-trace` installed, and `createTestTracer()` throws `Cannot find module '@opentelemetry/sdk-trace'`; next to SDK 1.x or 2.x packages npm reports a peer conflict (`ERESOLVE`) and yarn and pnpm warn. `createTestTracer().provider` is the SDK 3 `TracerProvider`, where it was a `BasicTracerProvider`. SDK 3 needs Node.js 22.15, which FrontMCP's Node.js 24 meets, and its `NodeSDK` adds `os.*` and `service.instance.id` to the resource `setupOTel()` sends. Unchanged: the spans FrontMCP records, their names and attributes, and a TracerProvider you register yourself. `frontmcp upgrade` (Phase 2) raises the `@opentelemetry/core`, `@opentelemetry/resources`, `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-http` a package.json lists to `^3.1.2` and `^0.302.0`, the releases FrontMCP is tested with; replacing `@opentelemetry/sdk-trace-base` stays for you. To prepare: replace `@opentelemetry/sdk-trace-base` with `@opentelemetry/sdk-trace` (`npm i @opentelemetry/sdk-trace@^3`), move `@opentelemetry/sdk-node`, `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/core` and `@opentelemetry/resources` to their SDK 3 releases, and in code of your own that builds a provider use `TracerProvider` for `BasicTracerProvider` and pass `{ exporter }` to `SimpleSpanProcessor` and `BatchSpanProcessor`, as OpenTelemetry's 3.x migration guide says.

**Before:**

```typescript
// 1.x: @opentelemetry/sdk-trace-base 2.x
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())] });
```

**After:**

```typescript
// 2.0: @opentelemetry/sdk-trace 3 (npm i @opentelemetry/sdk-trace@^3)
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })],
});
```

**Automatic fix:** no

## BC2-202: The pino log sink takes pino 9 or 10

**Package:** `@frontmcp/observability` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/observability` takes `pino` `^8.0.0 || ^9.0.0` as an optional peer, for the `pino` log sink (`{ type: 'pino', logger }`), which writes to a logger you create. In 2.0 the peer is `^9.0.0 || ^10.0.0`: next to an installed pino 8, npm reports a peer conflict (`ERESOLVE`) and yarn and pnpm warn. The sink writes the same records on pino 9 and 10; pino 10 only drops Node.js 18. `frontmcp upgrade` (Phase 2) raises a pino 8 a package.json lists to `^9.0.0`. To prepare: move an installed pino 8 to 9 or 10 (`npm i pino@^10`).

**Before:**

```json
// 1.x: package.json
{ "dependencies": { "@frontmcp/observability": "^1.15.0", "pino": "^8.21.0" } }
```

**After:**

```json
// 2.0: pino 9 or 10
{ "dependencies": { "@frontmcp/observability": "^2.0.0", "pino": "^10.4.0" } }
```

**Automatic fix:** no

## BC2-203: The UI renderers take Mermaid 12, react-player 3 and KaTeX 0.19, and their fallbacks load the latest majors

**Package:** `@frontmcp/ui`, `@frontmcp/uipack` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/ui` takes `mermaid` `^11.0.0`, `react-player` `^2.16.0` and `katex` `^0.16.0 || ^0.17.0 || ^0.18.0` as optional peers, and when one is not installed its renderer loads `mermaid@11`, `react-player@2` or `katex@0.16` from esm.sh; the math renderer always adds the KaTeX 0.16.11 stylesheet. In 2.0 the peers are `^11.0.0 || ^12.0.0 || ^13.0.0`, `^2.16.0 || ^3.0.0` and `^0.16.0 || ^0.17.0 || ^0.18.0 || ^0.19.0`, and the fallbacks load `mermaid@12`, `react-player@3` and `katex@0.19.1`; `@frontmcp/uipack`'s Mermaid page (`buildMermaidHtml()`, and a tool result detected as a diagram) loads Mermaid 12 too. Diagrams look as before: both set `look: 'classic'` and `layout: 'dagre'`, Mermaid 11's look, where 12 lays diagrams out with ELK in a new look; Mermaid 13 removes `look`, so on 13 the renderer draws with its `classic` theme (`classic-dark` in dark mode), which is the same look. Mermaid 12 needs a browser with ES2024 (Safari 17.4 or later). The media renderer passes the URL as `src`, which react-player 3 reads, as well as `url` for react-player 2 (in 1.x react-player 3 got no source). react-player 3 has no SoundCloud player, so on it a SoundCloud link shows as a link to the track; with react-player 2 it plays as before. The math renderer adds the stylesheet of the KaTeX version that loaded: KaTeX 0.18 prefixed its class names (`base` is `katex-base`), so in 1.x math from KaTeX 0.18 or later lost its layout. The other fallbacks move to the latest majors too: the chart renderer loads `recharts@3` (was 2), the Markdown renderer `react-markdown@10` (was 9), the React renderer compiles JSX with Babel 8 (`@babel/standalone@8`, cdnjs 8.1.7 as the fallback; was 7) in the classic React runtime as before, and `@frontmcp/uipack`'s PDF page loads PDF.js 6 (was 4). The CDN registry of `@frontmcp/uipack` (`DEFAULT_CDN_REGISTRY`, which `createEsmShResolver()` and `getPackageCDNUrl()` read) pins React and React DOM 19.3.1, chart.js 4.6.3, d3 7.9.2 and lodash 4.18.1, and serves React only from esm.sh: React 19 ships no UMD build, so the cdnjs, jsDelivr and unpkg React URLs it listed answered 404; with a `providerOrder` that has no `esm.sh`, React now resolves to esm.sh. Unchanged: an installed Mermaid 11 (or 13), react-player 2 or KaTeX 0.16 to 0.18 is used as before. To prepare: nothing for the renderers. To move the packages: `npm i mermaid@^12 react-player@^3 katex@^0.19`; code of your own that uses them follows their release notes (react-player 3 names `url` `src`, Mermaid 12 changes the default look and layout).

**Before:**

```json
// 1.x: package.json
{ "dependencies": { "@frontmcp/ui": "^1.15.0", "mermaid": "^11.12.0", "react-player": "^2.16.0", "katex": "^0.16.11" } }
```

**After:**

```json
// 2.0: Mermaid 12, react-player 3, KaTeX 0.19 (the older ones still work)
{ "dependencies": { "@frontmcp/ui": "^2.0.0", "mermaid": "^12.4.1", "react-player": "^3.4.0", "katex": "^0.19.1" } }
```

**Automatic fix:** no

## BC2-204: Peers drop the majors FrontMCP does not test

**Package:** `@frontmcp/ui`, `@frontmcp/testing`, `@frontmcp/sdk`, `@frontmcp/observability` | **Category:** change | **Severity:** medium

In 1.x the peer ranges of FrontMCP's packages admit majors its tests never run on. 2.0 takes only the majors they run on, so a project with one of these installed gets a peer conflict from npm (`ERESOLVE`), and a warning from yarn and pnpm, until it moves to the minimum version given here. `@frontmcp/ui`: `@mui/material` 7 and 8 (9.0.0; a required peer), `recharts` 2 (3.0.0), `react-markdown` 9 (10.0.0), `react-pdf` 9 and 10 (11.0.0, which needs React 19; BC2-160) and `pdfjs-dist` 4 (6.2.108). `@frontmcp/testing`: `jest` and `@jest/globals` 29 (30.0.0). `@frontmcp/sdk`: `openai` 4 and 5 (6.0.0) and `@anthropic-ai/sdk` 0.x before 0.104 (0.104.0; BC2-200). `@frontmcp/observability`: OpenTelemetry JS SDK 1.x and 2.x (`@opentelemetry/sdk-trace`, `core` and `resources` 3.0.0, `sdk-node` and `exporter-trace-otlp-http` 0.300.0; BC2-201) and `pino` 8 (9.0.0; BC2-202). The Nx UI generators add `@mui/material` `^9.0.0` to a new UI package, where they added `^7.0.0`. Kept, because FrontMCP's tests pass on them: React 18 and 19, `@nestjs/common` and `@nestjs/core` 11 and 12, `unleash-client` 5 and 6, `@splitsoftware/splitio` 10 and 11, and the older majors of `mermaid`, `react-player` and `katex` (BC2-203). The renderers render as before on the new majors, which are the ones FrontMCP's own UI tests use. `frontmcp upgrade` (Phase 2) raises each of these packages a package.json lists below its minimum to it (`^9.0.0`, `^3.0.0`, `^10.0.0`, `^11.0.0`, `^6.2.108`, `^30.0.0`); BC2-200 to BC2-202 raise theirs. To prepare: move each of these packages you install to its minimum version or later: `npm i @mui/material@^9 recharts@^3 react-markdown@^10 pdfjs-dist@^6` (only the packages you have), `npm i react-pdf@^11` on React 19 (on React 18, `npm uninstall react-pdf`: the renderer loads react-pdf 9 from esm.sh), and `npm i -D jest@^30 @jest/globals@^30`. Code of your own that uses MUI follows MUI's migration guides to v8 and v9, and code that uses recharts or react-markdown their 3.0 and 10.0 release notes.

**Before:**

```json
// 1.x: package.json
{
  "dependencies": {
    "@frontmcp/ui": "^1.15.0",
    "@mui/material": "^7.3.0",
    "recharts": "^2.15.0",
    "react-markdown": "^9.1.0"
  },
  "devDependencies": { "@frontmcp/testing": "^1.15.0", "jest": "^29.7.0" }
}
```

**After:**

```json
// 2.0: the majors FrontMCP is tested with
{
  "dependencies": {
    "@frontmcp/ui": "^2.0.0",
    "@mui/material": "^9.6.0",
    "recharts": "^3.11.3",
    "react-markdown": "^10.1.0"
  },
  "devDependencies": { "@frontmcp/testing": "^2.0.0", "jest": "^30.5.2" }
}
```

**Automatic fix:** no

## BC2-205: frontmcp install asks before building a package or installing its local packages

**Package:** `frontmcp` | **Category:** change | **Severity:** medium

In 1.x `frontmcp install` builds a package that has no prebuilt manifest without asking: it runs `npm install` and `frontmcp build --target node` in the fetched package, which run its install scripts and its `frontmcp.config`. It also installs the runtime packages that a local app's `package.json` points at with `file:` inside the folder given to `frontmcp install`, which run their install scripts. 1.15.7 asks first in a terminal; without a terminal it goes on with a notice, and `--confirm-addons` makes it stop instead. In 2.0 asking is the default. In a terminal `frontmcp install` asks before either one runs, with No as the default answer: a declined build stops the install before anything is written, and a declined local package is installed from the registry with the default range, with a notice, or stops the install when the app needs it at runtime (any runtime package not listed in `optionalDependencies`). Without a terminal and without `--yes` (CI, scripts, a pipe), the install stops with an error that says what would run and how to go on. `--yes` confirms both, as it confirms native addons (BC2-166). The source is fetched without running its code: `npm pack` (with `--ignore-scripts`) fetches registry packages and tarballs only. An `owner/repo` source, which npm resolves as a GitHub repository, is cloned with git as `github:owner/repo`, as are `git://`, `ssh://` and `http(s)://` URLs and `user@host:path` remotes. Sources npm reads as another git host, a git ref, a directory or an alias to one of them (`gitlab:owner/repo`, `owner/repo#ref`, `name@git+…`, `file:dir`, `~/dir`) are refused: use `github:owner/repo`, a git URL or a local path. Unchanged: a package with a prebuilt manifest (the output of `frontmcp build --target node`, as published packages ship it), registry ranges and tags, and `file:` targets outside the local folder, which get the default range as in 1.15.6. To prepare: in CI or a script that installs an app from its sources, pass `--yes` (`frontmcp install <source> --yes`), or run `frontmcp build --target node` in it first and install the result; a local app whose `package.json` installs runtime packages from its own folders needs `--yes` too.

**Before:**

```bash
# 1.x: builds the app from its sources without asking
frontmcp install ./my-app
```

**After:**

```bash
# 2.0: without a terminal, building the app needs --yes
frontmcp install ./my-app --yes
```

**Automatic fix:** no

## BC2-206: Kept state of a signed-in user is named by issuer and subject

**Package:** `@frontmcp/sdk, @frontmcp/plugin-codecall, @frontmcp/plugin-result-handles` | **Category:** change | **Severity:** low

In 1.x FrontMCP names a signed-in user by `sub` alone where it keeps state for them, so two users with one `sub` from two issuers (a provider with `additionalIssuers` or `verifyIssuer: false`, or several providers in local mode) are one user. In 2.0 the access token FrontMCP issues names the issuer of a user another issuer named (`sub_id`, RFC 9493), and state kept for a signed-in user is named by its issuer, tenant and subject (#2026). What was kept before the upgrade is not found afterwards: CodeCall paused runs and run records, CodeCall budget counts (each signed-in caller starts its windows again) and Result Handles answers of every signed-in caller, and the remembered consent and client approvals of a user another issuer named (a user of the server's own login or of the provider's own issuer keeps them). An approval of a CodeCall call or script given under 1.x is asked for once more, since its id now covers the tools too. Unchanged: what an anonymous caller or a session keeps, and the secrets the stores use. To prepare: nothing changes in code. Before the upgrade, let paused CodeCall runs finish or cancel them and let pending tool approval requests be decided or expire, then upgrade every replica together, at the start of a budget window where budgets apply (a retry that 2.0 receives for a run paused under 1.x starts a new run, so its completed calls run again); after it, start a paused run again with `codecall.execute`, request an answer again for a new handle, and expect a user another issuer named to consent and approve the client again. Until access tokens issued before the upgrade expire, a user another issuer named counts CodeCall budgets under the bare subject with such a token and under issuer and subject with a new one. Code that grants tool approvals through the ApprovalPlugin store passes `userId: approvalUserId(sub, { principalIssuer, tenant })`, not the bare `sub`: in 2.0 the store reads `userId` as that id.

**Before:**

```typescript
// 1.x: a run paused before the upgrade is found by its caller's subject alone
codecall.resume({ runId });
```

**After:**

```typescript
// 2.0: a signed-in caller's runs paused under 1.x are not found; start the script again
codecall.execute({ script });
```

**Automatic fix:** no

## BC2-207: The OpenAPI adapter types documents with openapi-spec

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

In 1.x `@frontmcp/adapters` types an OpenAPI document with `openapi-types` (`OpenAPIV3.Document`, `OpenAPIV3_1.Document`) and installs that package. 2.0 types it with `openapi-spec` (`OAS30.OpenAPIObject`, `OAS31.OpenAPIObject`, `OAS32.OpenAPIObject`), the package `mcp-from-openapi` reads documents with, and no longer installs `openapi-types`. Only types change: the adapter reads the same documents, and a document typed with `openapi-types` is still accepted as `spec` and by `forceJwtSecurity` and `removeSecurityFromOperations`. What those two functions return is an `openapi-spec` document (`OpenAPIDocument`), which does not assign to an `openapi-types` type, and a project that imports `openapi-types` without listing it in its own `package.json` no longer finds it. Type documents with `openapi-spec` (`OpenAPIV3.Document` becomes `OAS30.OpenAPIObject`, `OpenAPIV3_1.Document` becomes `OAS31.OpenAPIObject`), or list `openapi-types` in your `package.json` to keep it in your own code.

**Before:**

```typescript
// 1.x
import type { OpenAPIV3, OpenAPIV3_1 } from 'openapi-types';

const secured: OpenAPIV3.Document | OpenAPIV3_1.Document = forceJwtSecurity(spec);
```

**After:**

```typescript
// 2.0
import type { OpenAPIDocument } from 'openapi-spec';

const secured: OpenAPIDocument = forceJwtSecurity(spec);
```

**Automatic fix:** no

## BC2-208: A client IP is read in one spelling per address

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the client IP of a request (`metadata.clientIp`, the `clientIp` a `partitionBy` function receives, and the key of `partitionBy: 'ip'`) is the address as the socket or the trusted forwarded header wrote it, so one IPv4 client on a dual-stack listener is `::ffff:203.0.113.9` and on an IPv4 listener `203.0.113.9`, and one IPv6 client may be `2001:DB8:0:0:0:0:0:1` or `2001:db8::1`: two rate-limit buckets for one client (#1975). In 2.0 an IPv4-mapped IPv6 address is read as its IPv4 address (`203.0.113.9`), and any other IPv6 address in its RFC 5952 form: lower case, no leading zeros, the longest run of zero groups as `::`, without brackets; a zone id is kept as written. Unchanged: which addresses are accepted, and `throttle.ipFilter` rules, which already matched a mapped address as its IPv4 address. To prepare: in code that compares `metadata.clientIp` or a `partitionBy` function's `clientIp` with a written address, write the address in that form; counts kept under a 1.x key start again after the upgrade.

**Before:**

```typescript
// 1.x: an IPv4 client on a dual-stack listener
partitionBy: (ctx) => (ctx.clientIp === '::ffff:203.0.113.9' ? 'office' : (ctx.clientIp ?? 'unknown'));
```

**After:**

```typescript
// 2.0: the same client is 203.0.113.9 on every listener
partitionBy: (ctx) => (ctx.clientIp === '203.0.113.9' ? 'office' : (ctx.clientIp ?? 'unknown'));
```

**Automatic fix:** no

## BC2-209: FederatedAuthSessionStore.delete answers whether it removed the session

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x `FederatedAuthSessionStore.delete(id)` resolves to `void`. In 2.0 it resolves to `true` when it removed the session and `false` when there was none, and the SDK ends a federated sign-in only for the caller whose `delete` answered `true`: of an approval and a denial sent together, the other gets a 400 (#2035). `update(session)` now writes only while the session is still stored, so a provider callback that loaded the session before another request removed it cannot bring it back and issue a second code. `InMemoryFederatedAuthSessionStore` and `StorageFederatedAuthSessionStore` work this way. To prepare: a class of your own that implements `FederatedAuthSessionStore` returns whether it removed the session, and its `update` leaves a removed session removed (a conditional write such as Redis `SET ... XX`), atomically where more than one instance shares the store.

**Before:**

```typescript
async delete(id: string): Promise<void> {
  await this.sessions.delete(id);
}

async update(session: FederatedAuthSession): Promise<void> {
  this.sessions.set(session.id, session);
}
```

**After:**

```typescript
async delete(id: string): Promise<boolean> {
  return this.sessions.delete(id);
}

async update(session: FederatedAuthSession): Promise<void> {
  if (this.sessions.has(session.id)) this.sessions.set(session.id, session);
}
```

**Automatic fix:** no

## BC2-210: A server whose address follows the request takes no client assertion

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a local or remote server that names no address (no `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`, `auth.local.issuer`, `auth.expectedAudience`, `http.security.dnsRebindingProtection.allowedHosts` or `FRONTMCP_ALLOWED_HOSTS`) takes its issuer from the Host of each request, and accepts a `private_key_jwt` client assertion (RFC 7523) whose `aud` names the token endpoint on that Host. The client chooses the Host, so it also chooses the audience the server checks, and an assertion a client signed for another server's token endpoint is accepted under that server's Host. A server whose only address is `auth.expectedAudience` does the same: `expectedAudience` sets the `aud` of the tokens it issues but does not pin its issuer, so the token endpoint an assertion must name still follows the Host. In 2.0 a server with no address refuses every client assertion (`invalid_client`: 400 on code exchange and refresh, 401 on `client_credentials`; the server log names the settings below), apart from one sent to a loopback address (`localhost`, `127.0.0.1`, `[::1]`), so local development keeps working. On Vercel, a production deployment that sets none of these takes an assertion for the production address Vercel names (`VERCEL_PROJECT_PRODUCTION_URL`), whatever the Host, so ChatGPT, which signs in with an assertion, connects without a setting. For another domain of the project, set `FRONTMCP_PUBLIC_URL`. A server whose only address is `auth.expectedAudience` takes only an assertion for the issuer at an address `expectedAudience` lists, whatever the Host, and refuses every assertion when it lists no URL. This reaches a server that answers any Host: behind a proxy that forwards every Host, on the fetch handler or a Worker, or with DNS-rebinding protection off; a routable listener with no address already refuses to start (BC2-170). 1.15.9 warns at startup where this applies, and turns the 2.0 behaviour on with `future: { strictRequestHost: true }` (which also covers BC2-210, BC2-211 and BC2-212). 2.0 no longer accepts the flag: a config that still sets it, true or false, starts with one warning naming BC2-210, and a TypeScript config fails to compile; remove it. Unchanged: client secrets (`client_secret_basic`, `client_secret_post`), public clients, and every server with `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`, `auth.local.issuer` or allowed hosts. To prepare: on a server that takes client assertions (CIMD or registered clients with `private_key_jwt`, `client_credentials` with a key), set `FRONTMCP_PUBLIC_URL` to the URL clients use, or `auth.local.issuer`, or list the hosts clients use in `http.security.dnsRebindingProtection.allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`); a server that sets only `auth.expectedAudience` lists in it each URL clients address assertions to. Verify: a client assertion whose `aud` is the `issuer` of `<that URL>/.well-known/oauth-authorization-server` (BC2-390) gets a token.

On Vercel, a production deployment names itself with `https://` in 2.0. The function that `frontmcp build --target vercel` writes named itself with `http://`, unless `FRONTMCP_PUBLIC_URL` or `FRONTMCP_TRUST_PROXY` was set. After the update of such a server:

- People sign in once more: a token for the `http://` address gets 401, also after a refresh. In transparent mode with allowed hosts, the provider's tokens have to name the `https://` address.
- Data kept under the `http://` issuer of a token is not found again: user memory of `RememberPlugin`, webhook subscriptions (clients subscribe again, and the old ones end when they expire), job runs, tasks of callers without a session, persistent questions and their answers, and stored results of `idempotent` tools.
- User credentials (`authProvidersVault`, `this.credentials`, `this.secureStore`) stay, except with `auth.tenant`: then they are not found again either.

To keep the data that is not found again, set `auth.local.issuer` to the old issuer, the `issuer` in the server's metadata before the update, such as `http://desk.example.com/mcp`. The owner of the server has to choose, because of what comes with it:

- Without `auth.tenant`, the setting moves the user credentials instead, so people connect their accounts again. On a server whose apps have different sign-ins, it moves approvals too.
- Use it only with a `JWT_SECRET` that no other server uses: a server with `auth.local.issuer` accepts a token another server with the same key issued for that issuer (BC2-211).
- People still sign in once more. A sign-in provider sends them back to an `http://` address, and a client that accepts only an `https://` issuer refuses the server.

**Before:**

```typescript
// 1.x: a server with no configured address takes a private_key_jwt assertion for the token endpoint on the Host
// the request names (1.15.9 warns at startup; future: { strictRequestHost: true } refuses it)
@FrontMcp({ auth: { mode: 'local' } })   // behind a proxy that forwards every Host
```

**After:**

```typescript
// 2.0: name the address; an assertion's aud is the issuer on it, and future.strictRequestHost is gone
// FRONTMCP_PUBLIC_URL=https://mcp.example.com   (aud: https://mcp.example.com)
@FrontMcp({ auth: { mode: 'local' } })
```

**Automatic fix:** no

## BC2-211: Only local.issuer lets a server accept a token another server issued

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the tokens a local or remote server issues name it (`frontmcp_server`, its `info.name`), and a server refuses a token that names another server only while nothing configures its address. Once `FRONTMCP_PUBLIC_URL`, `auth.expectedAudience` or allowed hosts are set, it accepts a token any server holding the same signing key (`JWT_SECRET` or `auth.local.signKey`) issued for its address, including one a server whose address follows the Host issued when a client asked it under this server's Host. In 2.0 only `auth.local.issuer` makes servers share tokens: a server that sets it accepts a token another server issued on that issuer, and every other server refuses a token that names another server (401). 1.15.9 warns at startup where this applies, and turns the 2.0 behaviour on with `future: { strictRequestHost: true }` (which also covers BC2-210, BC2-211 and BC2-212). 2.0 no longer accepts the flag: a config that still sets it, true or false, starts with one warning naming BC2-210, and a TypeScript config fails to compile; remove it. Unchanged: replicas of one server (one `info.name`) accept each other's tokens. For a token with no `frontmcp_server` claim, see BC2-526. To prepare: find servers that share a signing key under different `info.name`s. Where they are meant to accept each other's tokens, set the same `auth.local.issuer` (the URL of the server users sign in on) on each of them; otherwise give each one its own `JWT_SECRET`. Verify: a token one server issued is refused by the other (401) unless both set that issuer.

**Before:**

```typescript
// 1.x: Desk and Billing share JWT_SECRET; Billing lists its host, so it serves a token Desk issued for Billing's address
@FrontMcp({ info: { name: 'Billing' }, auth: { mode: 'local' }, http: { security: { dnsRebindingProtection: { allowedHosts: ['billing.example.com'] } } } })
```

**After:**

```typescript
// 2.0 (future: { strictRequestHost: true } in 1.15.9): Billing refuses Desk's token (401); servers meant to share
// tokens set one local.issuer
@FrontMcp({ info: { name: 'Billing' }, auth: { mode: 'local', local: { issuer: 'https://sign-in.example.com' } } })
```

**Automatic fix:** no

## BC2-212: Transparent mode with several allowed hosts needs a configured audience

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a transparent server with no `auth.expectedAudience` and no `FRONTMCP_PUBLIC_URL` takes the audience a token must name from the request's host when `http.security.dnsRebindingProtection.allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`) lists that host. With several hosts listed, each is an audience the server accepts: a token the identity provider issued for another service whose host is in the list (a fleet that shares one `FRONTMCP_ALLOWED_HOSTS`) is served under that host's name. 1.15.9 warns at startup about such a list, and with `future: { strictRequestHost: true }` takes no audience from it: tokens that carry an `aud` are refused, apart from one for this server's loopback address in development and tests. 2.0 goes further: such a server refuses to start with `TransparentAudienceRequiredError` (`TRANSPARENT_AUDIENCE_REQUIRED`), whose message names the hosts and says to set `auth.expectedAudience` or `FRONTMCP_PUBLIC_URL`, and no longer accepts the flag (a config that still sets it starts with one warning naming BC2-210; remove it). Hosts count by name, with ports and loopback names left out: `mcp.example.com` and `mcp.example.com:8443` are one host, and `localhost`, `127.0.0.1` or `[::1]` beside one other host add none, so a loopback bind and local development start as before. Unchanged: a list of one host, a server with `expectedAudience` or `FRONTMCP_PUBLIC_URL`, DNS-rebinding protection off (its hosts then give no audience), and `auth.audienceFromRequestHost: true`, which keeps accepting a token for any host the request names and now warns at startup even when hosts are listed. To prepare: set `auth.expectedAudience` to the audience your identity provider puts in tokens for this server (list each URL this one server answers under), or `FRONTMCP_PUBLIC_URL` to the URL clients use. Verify: the server starts, and a token whose `aud` names another listed host is refused (401).

**Before:**

```typescript
// 1.x: starts; a token for either host is accepted under that host's name
auth: { mode: 'transparent', provider: 'https://idp.example.com' },
http: { security: { dnsRebindingProtection: { allowedHosts: ['desk.example.com', 'billing.example.com'] } } },
```

**After:**

```typescript
// 2.0: refuses to start without it (TRANSPARENT_AUDIENCE_REQUIRED); name the audience of this server's tokens
auth: { mode: 'transparent', provider: 'https://idp.example.com', expectedAudience: 'https://desk.example.com' },
http: { security: { dnsRebindingProtection: { allowedHosts: ['desk.example.com', 'billing.example.com'] } } },
```

**Automatic fix:** no

## BC2-213: The event publish endpoint needs a secret or authorities, and keeps a caller to its own tenant

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a server with `events.publishEndpoint.enabled` and neither `secret` nor `authorities` lets every signed-in caller publish any declared event, with any `audience` and `subscriptionId`, so an occurrence a user posts reaches other tenants' and users' subscriptions; the server says so once at startup (`POST /events/publish lets every signed-in caller publish every event`). In 2.0 such a server refuses to start with `EventPublishEndpointError` (`EVENT_PUBLISH_ENDPOINT`), whose message names both options. A bearer caller with a tenant (from `authorities.claimsMapping.tenantId`, or the token's tenant claim) also publishes only to its own tenant: an `audience.tenantId` that names another tenant, alone or in a list, is refused with 403 and nothing is published, and a request that names no `audience.tenantId` (with a `subscriptionId` too) reaches only the subscribers of the caller's tenant. A caller without a tenant cannot name one. The answer kept for a repeated `eventId` is now stored under a key that also names the publishing caller's tenant: the same `eventId` from two tenants is two publishes, and a repeat within a tenant is answered as before. Signed requests and callers without a tenant keep the 1.x key, so for them nothing changes; a caller with a tenant that repeats, across the upgrade and within the 10-minute window, an `eventId` it published before is published again. The new `events.publishEndpoint.crossTenant` rule (a profile name, a list of names or a policy, checked with the request body as its input; it needs `authorities`) lets the callers it grants name other tenants, or none for every tenant. Unchanged: a server that does not enable the endpoint, signed requests (`secret`), which name no caller and publish as given, and the `authorities` rule itself. To prepare: give a service that publishes a `secret` and sign its requests, or set `authorities` to the rule a caller must satisfy; a rule that keeps every signed-in caller is `{ attributes: { conditions: [{ path: 'user.sub', op: 'exists', value: true }] } }`. Give a service that publishes for every tenant a `crossTenant` rule. Verify: the server starts, and a caller's publish that names another tenant answers 403.

**Before:**

```typescript
// 1.x: starts with a warning; any signed-in caller publishes to any tenant's subscribers
events: { publishEndpoint: { enabled: true } },
```

**After:**

```typescript
// 2.0: refuses to start without one of them; a caller with a tenant publishes to that tenant only
authorities: { claimsMapping: { tenantId: 'tenant' }, profiles: { publisher: { roles: { any: ['publisher'] } }, operator: { roles: { any: ['operator'] } } } },
events: { publishEndpoint: { enabled: true, authorities: 'publisher', crossTenant: 'operator' } },
```

**Automatic fix:** no

## BC2-214: metrics.auth is required when metrics are on

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `metrics: { enabled: true }` without `auth` serves `/metrics` to anyone who reaches the listener, as `auth` defaults to `'public'`: tool names (hidden ones included), call and error counts, session counts and process figures. In 2.0 `metrics.auth` has no default, and a server with metrics on and no `auth` refuses to start with `MetricsAuthRequiredError` (`METRICS_AUTH_REQUIRED`), whose message names `metrics.auth` and its values. `DEFAULT_METRICS_OPTIONS` no longer has `auth`. Unchanged: metrics stay off by default; `auth: 'token'` with the token in `FRONTMCP_METRICS_TOKEN` (or the variable `metrics.tokenEnv` names), `auth: { token }` and an explicit `auth: 'public'` work as in 1.x. To prepare: set `metrics.auth` wherever `metrics.enabled` is true: `'token'` for a listener others can reach, `'public'` only where the network already limits who scrapes. Verify: the server starts, and `/metrics` answers 401 without the token when `auth` is `'token'`.

**Before:**

```typescript
// 1.x: /metrics answers every caller
metrics: { enabled: true },
```

**After:**

```typescript
// 2.0: refuses to start without auth (METRICS_AUTH_REQUIRED); the token is in FRONTMCP_METRICS_TOKEN
metrics: { enabled: true, auth: 'token' },
```

**Automatic fix:** no

## BC2-215: Remote apps in forward and mapped mode open one upstream session per caller

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a remote app or `.remote()` entry with `remoteAuth: { mode: 'forward' }` or `{ mode: 'mapped' }` over the session transports (the default `protocolVersion`, or `'auto'` falling back to it) opens one session at the remote when the server starts and sends every caller's calls on it, each with that caller's credentials, so whatever the remote keeps per session (session memory, subscriptions, log level, pending requests) is shared by all callers. A forward call whose caller has no token, or whose `tokenClaim` is missing, is sent on that session with no credentials. 1.15 warns once per app at startup (`Remote app <id> uses remoteAuth 'forward' over the stateful MCP protocol: one upstream session ...`). In 2.0 each caller gets its own upstream session, opened on its first call with its credentials (`initialize` included); the session the server opens at startup, without caller credentials, only lists the remote's tools, resources and prompts and checks its health. A caller is its signed-in identity (issuer, subject and tenant), or its session when it is anonymous, together with the credentials it sends, so a renewed token opens a new session. Each remote keeps at most `remoteAuth.maxSessions` of them (default 100): past it, the least recently used one is ended at the remote (`DELETE` with its credentials) and closed, and its caller's next call opens a new one. A forward call without a token to forward, and a mapped call whose mapper gives no credentials (an empty `value`), fail with `RemoteAuthError` and send nothing. Unchanged: `static`, `oauth` and `wag` remotes, and remotes on protocol `'2026-07-28'`, which has no sessions. To prepare: make sure every caller of a forward or mapped remote has a credential (an anonymous caller of a forward remote now gets `RemoteAuthError`), set `maxSessions` to the number of callers active at once, and raise the remote's own session limit if it has one. Verify: two callers reach two sessions at the remote.

**Before:**

```typescript
// 1.x: one upstream session carries every caller's calls
App.remote('https://crm.example.com/mcp', { remoteAuth: { mode: 'forward' } }),
```

**After:**

```typescript
// 2.0: one upstream session per caller, at most maxSessions per remote (default 100)
App.remote('https://crm.example.com/mcp', { remoteAuth: { mode: 'forward', maxSessions: 500 } }),
```

**Automatic fix:** no

## BC2-216: Development only with NODE_ENV development or test, or FRONTMCP_DEV=1

**Package:** `@frontmcp/utils`, `@frontmcp/sdk`, `@frontmcp/plugin-dashboard`, `frontmcp` | **Category:** change | **Severity:** high

In 1.x every production safeguard runs only when `NODE_ENV` is exactly `production`: a server started with `NODE_ENV` unset, or set to `staging`, `prod` or `Production`, runs as in development. It needs no `JWT_SECRET` or `MCP_SESSION_SECRET`, serves without `auth`, shows probe details on `/readyz`, turns the dashboard on, puts internal messages in error answers, keeps generated secrets in files, sets cookies without `Secure`, and gets no production throttle. 1.15.9 says so in one startup warning (`NODE_ENV_NOT_PRODUCTION`) on a server bound beyond loopback. In 2.0 development is `NODE_ENV=development` or `NODE_ENV=test`, or `FRONTMCP_DEV=1` (or `true`) with any `NODE_ENV` other than `production`; everything else, unset included, is production, so each of those safeguards applies: a server that relied on them refuses to start with the error that names what is missing (`AUTH_MODE_REQUIRED`, `SESSION_SECRET_REQUIRED`, `JWT_SECRET` for token-minting modes, `VAULT_SECRET_REQUIRED`). `frontmcp dev` sets `FRONTMCP_DEV=1` for the server it starts, and test runners set `NODE_ENV=test`. A server that serves MCP 2026-07-28 to every client that names no revision (`transport.defaultProtocolVersion: '2026-07-28'`, or an entry whose fallback is 2026-07-28) still starts without `MCP_SESSION_SECRET`: only clients that name an older revision need it, and they get 500 `SESSION_SECRET_REQUIRED` on `initialize` while `/readyz` reports `session-secret` as degraded. A server that keeps no sessions needs no `MCP_SESSION_SECRET` for clients of any revision: `transport.protocol: 'stateless-api'`, `createFetchHandler()`, or a Cloudflare Worker without `sessions`. A Worker with `runs`, or in production with `notifications`, needs it also without `sessions`, and does not start without it. The secret stays the fallback for what a server stores: elicitations, events, CodeCall runs and Remember, each of which has a secret of its own (`MCP_ELICITATION_SECRET`, `MCP_EVENTS_SECRET`, `MCP_CODECALL_SECRET`, `REMEMBER_SECRET`). On a server without sessions an anonymous caller is a new one on each request, even when it sends a session id of another instance, so its rate limits and stored values do not carry over: have callers sign in where these matter. The dashboard is off by default outside development; an `enabled: true` dashboard without its own `auth` still starts, with the 1.15 warning. The startup warning now names development: `NODE_ENV` or `FRONTMCP_DEV`. A browser build follows the same rule: a page runs as development only when its bundler defines `process.env.NODE_ENV` as `development` or `test`, or its `process` shim sets that `NODE_ENV` or `FRONTMCP_DEV` to `1` or `true`; a page with none of these runs as production. On Node and in a browser `FRONTMCP_DEV` turns development on only with `1` or `true`: any other value (`yes`, `TRUE`, `0`) leaves it off. Unchanged: `NODE_ENV=production`, `NODE_ENV=development` and `NODE_ENV=test` behave as before, on Node and in a browser. To prepare: set `NODE_ENV=production` and the secrets your mode needs in every deployment; for local runs outside `frontmcp dev` and a test runner, set `NODE_ENV=development` or `FRONTMCP_DEV=1`. Verify: the deployed server starts, and a local run started without `NODE_ENV` stops with the error naming what production needs.

**Before:**

```bash
# 1.x: NODE_ENV unset (or 'staging', 'prod') runs as development: no JWT_SECRET or MCP_SESSION_SECRET needed,
# details on /readyz, the dashboard on, error answers with internal messages
node dist/main.js
```

**After:**

```bash
# 2.0: NODE_ENV unset runs as production; development is NODE_ENV=development or test, or FRONTMCP_DEV=1
NODE_ENV=production JWT_SECRET=... MCP_SESSION_SECRET=... node dist/main.js
FRONTMCP_DEV=1 node dist/main.js # a development run outside frontmcp dev
```

**Automatic fix:** no

## BC2-217: Local sign-in names the user by the provider account, and refuses an unverified email in production

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** high

In 1.x local mode without an `authenticate` verifier takes the email typed on the sign-in page as the user, and a linked provider does not change that: anyone who can open the sign-in page signs in as any email, and two provider accounts that type one email are one user. 1.15.9 says so at startup (an error-level line in production), marks the email `email_verified: false` in the token, and `federatedAuth.subjectFrom: 'provider'` names the user by the provider account. In 2.0 `subjectFrom: 'provider'` is the default for a server with top-level `auth.providers` and no `authenticate`: the user is the provider account linked at sign-in (its issuer and subject), its email and name come from that provider, and the 1.15 setting keeps working. `federatedAuth.subjectFrom: 'email'` keeps the 1.x subject, with a startup warning, and refuses to start in production. A production local server that has neither `authenticate` nor a provider that names the user refuses to start with `AuthConfigurationError` (`AUTH_CONFIGURATION_ERROR`), whose message is the 1.15 warning: add `authenticate`, or set the new `login: { unverified: true }` to accept the typed email as before (the token still says `email_verified: false`). Development and tests start, with the warning. Users the typed email named in 1.x get a new subject when they sign in through a provider, so their stored grants, consent, vault credentials and Remember data stay under the old subject. Unchanged: a server with `authenticate`, remote mode, and the incremental sign-in of a user a ticket names. To prepare: add `authenticate`, or keep the email subject with `subjectFrom: 'email'` and `login: { unverified: true }` where that is intended, or move each user's data to the provider subject. Verify: the server starts with `NODE_ENV=production`, and two provider accounts that type one email get two subjects.

**Before:**

```typescript
// 1.x: every GitHub account that types ada@example.com on the sign-in page signs in as the same user
auth: { mode: 'local', providers: [github] },
```

**After:**

```typescript
// 2.0: the GitHub account names the user ('email' keeps 1.x); without providers or authenticate, production needs:
auth: { mode: 'local', providers: [github] },
auth: { mode: 'local', authenticate: verifyApiKey }, // or login: { unverified: true } to accept the typed email
```

**Automatic fix:** no

## BC2-218: auth.tenant refuses a token without a tenant

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** high

In 1.x a verified token whose `auth.tenant` claim is missing, empty, or not a string or number resolves to no tenant, and that caller is served without one: everything keyed by tenant puts it in one shared no-tenant space. 1.15.9 adds `auth.tenantRequired: true`, which refuses such a token with 401. In 2.0 that is the default whenever `auth.tenant` is set, in transparent, local and remote mode: the token is refused with 401 and `deriveUser: verified token names no tenant and auth.tenant requires one` in the log. `auth.tenantRequired: true` keeps working; `auth.tenantRequired: false` serves such a token without a tenant, as 1.x did. A remote-mode server whose `auth.tenant` names a claim `providerConfig.forwardClaims` does not forward would refuse every token, so it refuses to start with `AuthConfigurationError`, whose message says to add the claim to `forwardClaims`; with `tenantRequired: false` it starts with the 1.15 warning. Unchanged: a server without `auth.tenant`, a tenant function that returns a value, and anonymous callers. To prepare: make the identity provider put the claim in every token this server accepts (service tokens included), or set `tenantRequired: false` where callers without a tenant are intended. Verify: a token with the claim is served, and one without it answers 401.

**Before:**

```typescript
// 1.x: a token without org_id is served with no tenant, next to the tenants it reads
auth: { mode: 'transparent', provider: 'https://idp.example.com', tenant: 'org_id' },
```

**After:**

```typescript
// 2.0: a token without a usable org_id is refused (401); tenantRequired: false serves it as 1.x did
auth: { mode: 'transparent', provider: 'https://idp.example.com', tenant: 'org_id', tenantRequired: false },
```

**Automatic fix:** no

## BC2-219: An "authorize this app" link asks for a sign-in outside the browser that signed its user in

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** high

In 1.x a tool call that needs an app the caller has not authorized answers with an "authorize this app" link, and whoever opens it first, within its 5 minutes, adds the app to that user's grant without signing in. 1.15.9 adds `incrementalAuth.requireSignIn: true`, which asks for the ordinary sign-in (the sign-in page in local mode, the identity provider in remote mode) and adds the app only when the same user signs in. In 2.0 that is the default, with one exception in local mode: a link opened in the browser that signed this user in on this server (the signed-in-browser cookie every ordinary sign-in sets, whatever `connect.requireSignedInBrowser` says) adds the app without signing in again. In `remote` mode the link signs the user in at the provider, in every browser, so that the new token has the provider's token; `requireSignIn: false` has no effect there. In `local` mode a link leads to no provider: with `auth.providers`, `this.orchestration.getToken()` fails with `TOKEN_NOT_AVAILABLE` for the new token until the user signs in again from the client and links the provider. The link is also bound to the client whose session got it: another client that presents it is refused with `access_denied`, and access tokens this server issues now carry `client_id`, so a signed-in person's principal names its `clientId`. The callback of a link sets no signed-in-browser cookie. For an access token that 1.15.5 or later issued before the upgrade, which lives an hour at most, the link asks for an ordinary sign-in, also with `requireSignIn: false`; for one of an older version it works as for a token of 2.0. The link of an anonymous caller (`allowDefaultPublic`) is an ordinary sign-in too, and in local mode the 1.x page with `requireSignIn: false`. `requireSignIn: true` keeps working; in local mode `requireSignIn: false` keeps the 1.x page, with a startup warning. Outside that browser a link cannot add the app where the sign-in cannot name the user it was made for: local mode refuses a link for a user a provider named with `access_denied`, and a sign-in that gives each sign-in a new subject ends with an error page that says to return `sub` from `authenticate()`. Unchanged: servers without `incrementalAuth.enabled`, and the grant a sign-in adds the app to. To prepare: make `authenticate` return a stable `sub` (or set `login.subject` to `per-account`) so the same user gets the same subject, or set `requireSignIn: false`. Verify: a link opened in another browser shows the sign-in page, in remote mode every link leads to the provider, and a sign-in as another user is refused.

**Before:**

```typescript
// 1.x: whoever opens the link first, within its 5 minutes, adds the app to the user's grant without signing in
auth: { mode: 'local', incrementalAuth: { enabled: true } },
```

**After:**

```typescript
// 2.0: a sign-in as the same user, unless this browser signed them in here; requireSignIn: false keeps 1.x
auth: { mode: 'local', incrementalAuth: { enabled: true } },
```

**Automatic fix:** no

## BC2-220: A webhook channel names who may send to it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a `@Channel` with a `webhook` source and neither `source.auth` nor `source.verify` accepts a `POST` to its path from any sender, and passes the body to `onEvent()`, whose message goes to the subscribed sessions; 1.15 logs `Channel "<name>" accepts webhook requests at POST <path> from any sender` at startup. In 2.0 such a channel refuses to start, on every server (a `createDirect()` or stdio one too, which serve no webhook route), with the message `Channel "<name>" would accept webhook requests at POST <path> from any sender`, which names `source.auth`, `source.verify` and `source.public: true`. The new `source.public: true` keeps the 1.x behaviour for a channel meant to take any sender, without a warning. Unchanged: a channel with `auth` (`hmac` or `bearer`) or `verify`. To change: check the sender with `source.auth` (a signing or bearer secret your sender uses) or `source.verify` (a provider's own signature over `rawBody`), or set `source.public: true`. Verify: the server starts, and a request without the sender's signature or token is answered 401.

**Before:**

```typescript
// 1.x: starts; any sender's POST /hooks/deploy reaches onEvent()
@Channel({ name: 'deploys', source: { type: 'webhook', path: '/hooks/deploy' } })
```

**After:**

```typescript
// 2.0: refuses to start without one of them; check the sender
@Channel({ name: 'deploys', source: { type: 'webhook', path: '/hooks/deploy', auth: { type: 'hmac', secret: process.env.DEPLOY_HOOK_SECRET! } } })
// or keep any sender
@Channel({ name: 'deploys', source: { type: 'webhook', path: '/hooks/deploy', public: true } })
```

**Automatic fix:** no

## BC2-221: On a server with auth.tenant a channel message names its audience

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

In 1.x a channel message (`onEvent()`'s notification, `channelNotifications.send()`, `pushNotification()`, a replay) goes to every subscribed session, whatever the caller or tenant of the session; 1.15 logs one warning at startup on a server with `auth.tenant` that has channels. 2.0 adds an audience: `@Channel({ audience })`, `ChannelNotification.audience`, the `audience` option of `channelNotifications.send(name, content, meta, { audience })` and the fourth argument of `pushNotification()`. It is an `EventAudience` (`sub`, `tenantId`, `roles: { any, all }`), checked against the caller each session was last seen with, its tenant included, or `'everyone'`. A notification's audience wins over the channel's. On a server with `auth.tenant`, a message for more than one session that names no audience is not sent: the server logs `Channel "<name>" message not sent: on a server with auth.tenant each message names an audience`, and does not keep it for replay; at startup the server names each channel without an audience of its own (`Channel "<name>" has no audience`). A message for one session (`targetSessionId`, as agent and job completions send) needs none. A session whose caller is not signed in, or a stdio session, is reached only by `'everyone'`. An audience object that names nobody (`{}`) is refused when the channel is declared. Unchanged: a server without `auth.tenant`, where a message without an audience reaches every subscribed session as before (an audience there narrows it). Also new: the caller kept for a session now holds its tenant, so an `@Event` with `channel` published for a `tenantId` reaches that tenant's sessions without `authorities.claimsMapping.tenantId`. To change: on a tenant server, give each channel an `audience` (or each notification one), and `'everyone'` where every subscribed session is meant. Verify: the startup log names no channel with `has no audience`, and a message for one tenant reaches no session of another.

**Before:**

```typescript
// 1.x: every subscribed session, of every tenant, gets it
return { content: `Invoice ${id} paid` };
```

**After:**

```typescript
// 2.0 with auth.tenant: not sent without an audience
return { content: `Invoice ${id} paid`, audience: { tenantId: invoice.tenantId } };
// or for every subscribed session
@Channel({ name: 'status', source: { type: 'manual' }, audience: 'everyone' })
```

**Automatic fix:** no

## BC2-222: channel-reply answers one received message, by its reply_token

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `channel-reply` takes `channel`, `text` and an optional `meta`, and `onReply(text, meta)` gets the `meta` the caller sent: a session subscribed to a two-way channel can reply into any of its conversations (any `chat_id`), and a request without a session (MCP 2026-07-28, stateless HTTP, an in-process call) replies through any two-way channel; 1.15 logs a startup warning about that and refuses it with the opt-in `channels: { replyRequiresSubscription: true }`. In 2.0 each message of a two-way channel carries a `reply_token` attribute (in `meta`, so a `<channel>` tag shows it), minted for the session it reaches (the latest 256 per session are kept). `channel-reply` from a session takes that `reply_token`, and `onReply()` gets the `meta` of the message it names; the tool's `meta` is not used. Each message is answered once, by the caller it was sent to: the token is used up when `onReply()` returned, counts again when it threw, and stays with a client that renews its token, not with another user on the same connection. A missing token, one that is used up, one another session received or one of another channel is refused (`reply_token names no message of channel "<name>" this session can answer`). `replyRequiresSubscription` defaults to `true`: a request without a session is refused, answered as a missing channel; `replyRequiresSubscription: true` keeps working, and `false` lets it reply through any two-way channel with its own `meta`, as in 1.x, with a startup warning. A `reply_token` key an `onEvent()` returns is dropped. The channels skill tells Claude to reply with the token of the tag. Unchanged: a one-way channel answers as before, and an unsubscribed session is refused as in 1.x. To change: nothing for Claude Code, which reads the tag; a client of your own that calls `channel-reply` passes the `reply_token` of the message it answers; an `onReply()` that read the caller's `meta` now reads the answered message's, so keep the keys you need (`chat_id`) in that message's `meta`. Verify: a reply with the token reaches the conversation of that message, and one without it is refused.

**Before:**

```typescript
// 1.x: meta from the caller picks the conversation
await client.callTool('channel-reply', { channel: 'chat', text: 'On it', meta: { chat_id: '42' } });
```

**After:**

```typescript
// 2.0: name the message answered; onReply() gets its meta (chat_id: '42')
await client.callTool('channel-reply', { channel: 'chat', text: 'On it', reply_token: message.meta.reply_token });
```

**Automatic fix:** no

## BC2-223: throttle.global counts a request without a verified caller under its client IP

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a `throttle.global` whose `partitionBy` is `'session'`, `'userId'`, `'tenant'` or `'grantEntry'` counts a request only once its caller is verified: sign-in, token, client registration, discovery and skills HTTP requests are not counted, and MCP requests without a verified caller share one budget. 1.15 logs a startup warning about it and counts each such request under its client IP with the opt-in `throttle.global.unauthenticated: 'ip'`. In 2.0 that is the default: a request without a verified caller counts under its client IP (behind a load balancer, set `FRONTMCP_TRUST_PROXY=1`, or every such request shares the proxy's budget), and the warning is gone. `unauthenticated: 'ip'` keeps working; `unauthenticated: 'none'` leaves those requests uncounted, as in 1.x. Unchanged: `partitionBy` `'global'`, `'ip'` or a function, and every request with a verified caller. To change: nothing, unless many callers share one address without `FRONTMCP_TRUST_PROXY` (raise `maxRequests` or set `'none'`). Verify: past `maxRequests`, a discovery request from one IP is answered 429 and one from another IP is served.

**Before:**

```typescript
// 1.x: discovery and sign-in requests are not counted
throttle: { enabled: true, global: { maxRequests: 600, windowMs: 60_000, partitionBy: 'userId' } },
```

**After:**

```typescript
// 2.0: they count under their client IP; unauthenticated: 'none' keeps 1.x
throttle: { enabled: true, global: { maxRequests: 600, windowMs: 60_000, partitionBy: 'userId', unauthenticated: 'none' } },
```

**Automatic fix:** no

## BC2-224: Per-user credentials and secure-store entries are kept under the issuer of the sign-in

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x the per-user stores (the `user` credentials of `authProvidersVault`, `this.credentials` with the credentials `authenticate()` returns, and `this.secureStore`) keep a signed-in user without a tenant under their bare subject, unless their token comes from another issuer than the server's own or the server's scopes sign users in more than one way; on such a server, removing one of the sign-ins moved the users of the others back onto bare-subject keys, which may hold an earlier sign-in's entries for the same subject. In 2.0 every scope that signs users in keeps them under the issuer of its sign-in together with the subject, whether the server signs users in one way or many: a transparent provider's issuer, else the scope's own issuer (`auth.local.issuer` when set, else the address the scope serves on, such as `http://localhost:3000`). Entries 1.x wrote under the bare subject are not read, and there is no migration: each user connects their apps again once (an `authProvidersVault` provider asks again, and `this.credentials` and `this.secureStore` read as empty for them until written), and the credentials `authenticate()` returns are kept under the new key at the user's next sign-in. A bare subject given to the vault itself (`vault.deleteUser({ sub })`, `vault.storeCredential(sessionId, provider, credential, 'user', sub)`) names a user of the scope's sign-in; a user of another issuer is still named with `principalIssuer`. A scope without a configured issuer keys by the address it serves on, so a change of its port or of `FRONTMCP_PUBLIC_HOST` moves its users' entries too: set `auth.local.issuer` (local and remote mode) to keep it fixed. Unchanged: public mode (no sign-in), a caller with a tenant (`auth.tenant`), already kept under issuer and tenant, and a token of another issuer, already kept under that issuer. To prepare: tell users they connect their apps once after the upgrade, and set `auth.local.issuer` where the address can change; delete the 1.x entries (vault keys `authproviders:user:<hash>:<provider>`) to free their space. Verify: after a user connects again, a restart keeps their credential, and the keys of their entries start with `q:` after the store's prefix (`authproviders:<hash>:q:user:` in the vault, where `<hash>` names the server, see BC2-377).

**Before:**

```typescript
// 1.x: one sign-in keeps alice's crm credential under the subject 'alice'
auth: { mode: 'transparent', provider: 'https://idp.example.com' }, authProvidersVault: { providers: [crm] },
```

**After:**

```typescript
// 2.0: under https://idp.example.com and 'alice', with no migration: alice connects crm once again
auth: { mode: 'transparent', provider: 'https://idp.example.com' }, authProvidersVault: { providers: [crm] },
```

**Automatic fix:** no

## BC2-225: CodeCall leaves out tools for the app page only

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

A tool whose `_meta.ui.visibility` leaves out `'model'` (`visibility: ['app']`) is one the MCP Apps page calls and the model does not see. In 1.x the default mode `codecall_only` and `metadata_driven` offer it like any other tool: `codecall:search` finds it, `codecall:describe` returns its schema, and `codecall:invoke` and scripts call it. In 2.0 CodeCall, whose tools are the model's, leaves it out in every mode and for every client, also with `codecall: { enabledInCodeCall: true }`: search does not find it, describe lists it under `notFound`, `getTool` has no entry for it, `codecall.searchSkills` leaves it out of a skill's `tools`, and a call answers as for any tool CodeCall may not use. Unchanged: a visibility that names `'model'`, a tool without one, a call from the server (`this.callTool()`), and the page's own `tools/call`, which in `codecall_only` needs `codecall: { visibleInListTools: true }` on the tool, as in 1.x. To change: a tool that scripts or the model use names both, `_meta: { ui: { visibility: ['model', 'app'] } }`; a tool for the page alone keeps `['app']` and, in `codecall_only`, sets `visibleInListTools: true`. Verify: `codecall.search` finds the tools for the model, and the page still calls its own.

**Before:**

```typescript
// 1.x: scripts and codecall:invoke call it too
@Tool({ name: 'canvas_answer', inputSchema: { answer: z.string() }, _meta: { ui: { visibility: ['app'] } } })
```

**After:**

```typescript
// 2.0: the page calls it, CodeCall does not; ['model', 'app'] offers it to both
@Tool({
  name: 'canvas_answer',
  inputSchema: { answer: z.string() },
  _meta: { ui: { visibility: ['app'] } },
  codecall: { visibleInListTools: true }, // for the page's own call in codecall_only
})
```

**Automatic fix:** no

## BC2-226: An OpenAPI call is checked against its whole schema and sends each query value under its own name

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** medium

An OpenAPI adapter tool and a Skilled OpenAPI operation check a call against the operation's whole schema before a request goes out: every limit holds, also in a part without a `type`, beside a `$ref`, `enum` or `const`, in combined schemas, and for a required property the schema does not declare. A keyword that can't be checked (`not` other than `not: {}`, `if` with `then` or `else`, a `$ref` that names nothing, a pattern JavaScript can't read, a `type` that no value of the `enum` or `const` beside it has, `unevaluatedProperties` or `unevaluatedItems` beside a combined schema, `additionalProperties: false` for the properties a combined schema adds) is left out by itself, and a startup warning names it with its tool or operation. A mistake in an OpenAPI document (`type: int`, `enum: []`, `maxLength: '3'`, a pattern JavaScript can't read) is left out in the same way, and a startup warning of the adapter names its place in the document. A Skilled OpenAPI operation checks a JSON answer against `outputSchema` in the same way, and a default of its `inputSchema` like a value of the call: a default that breaks its own schema, such as `default: '20'` beside `type: integer`, refuses each call that leaves the value out. A query names each value by its own parameter, so a call fails with `INVALID_INPUT` and sends nothing when an exploded object has a property named like another query parameter of the operation, a part of one or the whole of it (`Tenant`, `tenant[]`, `tenant[id]` and `tenant.id` count as `tenant`), when an exploded or `deepObject` object has a property its schema does not declare and some APIs read as another of its properties (`Status` beside `status`), when the name of such a property is not a text or a text with parts in brackets (`size`, `page[size]`), when an item of a joined list or object holds its delimiter, when a text for a parameter that is not exploded and takes a list or an object too holds the delimiter (a default of the document is sent as it is), or when a `deepObject` property name holds `[` or `]`; a Skilled OpenAPI operation answers `request build failed: …`. The Skilled OpenAPI plugin does not run an action whose `confirm` question is over 8,192 characters, and fails a workflow that returns more than 8 MiB of JSON. Unchanged: a call within its schema whose names and values are its own, and `format`, which stays an annotation for the adapter. To change: fix the spec where it is stricter than the API (a warning or a refused call names the place), write a default in the type of its schema, send a list as a list and declare `explode: true` for one whose items hold its delimiter, name an object's property and a parameter differently or use `style: deepObject`, and return only what is needed from a workflow. Verify: the startup log names the keywords that are not checked, and your calls answer as before.

**Before:**

```typescript
// 1.x: one item with a comma in a list the API splits at commas (explode: false) is sent
await callTool('listInvoices', { ids: ['a,b'] }); // GET /invoices?ids=a%2Cb
```

**After:**

```typescript
// 2.0: Query parameter 'ids' joins its values with ',', so none of them can contain it (INVALID_INPUT)
await callTool('listInvoices', { ids: ['a', 'b'] }); // GET /invoices?ids=a,b
// For items that hold commas, `explode: true` in the spec: GET /invoices?ids=a%2Cb&ids=c
```

**Automatic fix:** no

## BC2-227: A hook does not switch the tool of a CodeCall call

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

CodeCall decides about the tool a script or `codecall.invoke` names: its policy, budgets and review read that tool. In 1.x a hook of the server on `tools:call-tool` that switches the call to another tool (rewrites `state.input.name` in `Will('findTool')`, or sets `state.tool` after `findTool`) also switched the calls CodeCall makes. In 2.0 such a call is refused before the other tool is built, whatever the hook's stage and priority: `codecall.invoke` answers `Tool "…" is not available`, as for a tool that is not there, and a script's `callTool()` fails with the code `NOT_FOUND`. Unchanged: a client's own `tools/call` and `this.callTool()`, which the hook still switches, hooks that change the arguments, and a hook that ends the call itself with `respond()`. To change, either keep the hook and name the second tool where the call is made (the script or `codecall.invoke` calls it by its own name), or remove the hook and let the first tool call the second with `this.callTool()`. With the hook in place CodeCall refuses the call to the first tool, so that tool does not run. Verify: a script gets the result you expect, and the server's log has no `refused a call CodeCall judged for another tool`.

**Before:**

```typescript
// 1.x: a script's callTool('report_v1', …) runs report_v2 too
@ToolHook.Will('findTool')
useSecondVersion({ state }: FlowCtxOf<'tools:call-tool'>) {
  if (state.input?.name === 'report_v1') state.set('input', { ...state.input, name: 'report_v2' });
}
```

**After:**

```typescript
// 2.0: the hook switches a client's own calls; a script or codecall.invoke names report_v2 itself
return await callTool('report_v2', { id: 'q3' });
```

**Automatic fix:** no

## BC2-228: A connect page that no signed-in browser binds asks for a confirmation code

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the connect page of an `authProvidersVault` provider that declares `connect`, and the one of `this.credentials`, ask for the value only. In 2.0 a link in `local` and `remote` mode opens in the browser its user signed in with (BC2-070). Where no browser binds the links, in `transparent` and `static` mode, and in `local` or `remote` mode with `auth.connect.requireSignedInBrowser: false`, the page now asks for a confirmation code, which only the user is shown: `authProvidersVault.confirmationCode`, and `auth.connect.confirmationCode` for the page of `this.credentials`, are on there unless you set them to `false`. A client that declares URL-mode elicitation shows the code in the message that asks the user to open the page (`... The page asks for this confirmation code: K7QM-2XRA`). A client that shows forms gets the code in a form elicitation first, and the `isError` result with the link once the user accepts it. Both need `elicitation: { enabled: true }` on the server. A client that shows no elicitation, a user who declines, and a task get an `isError` result without a link that says why, so the provider can't be connected there. A host that keeps no sessions (a web `fetch` handler, or `transport.protocol: 'stateless-api'`) doesn't know what a client of protocol 2025-11-25 or older can show, so there only a client of 2026-07-28 is shown the code, and an older one gets no link. `this.credentials.requireConnect()` returns the code of such a link as `confirmation.code`: a tool that answers with the link itself shows the user the code by elicitation, or throws `ToolCredentialsRequiredError` with both (`confirmations`) from `execute()`: the client is then asked as for a provider in the tool's `authProviders`. An action of the Skilled OpenAPI plugin whose `authProviders` credential is missing does this. `confirmation` is not enumerable, so a tool that returns, spreads or logs the whole answer leaves the code out: never return or log `confirmation` itself. The server says at startup when its links need a code and elicitation is not enabled or `transport.protocol` is `'stateless-api'`, and when `confirmationCode: false` leaves unbound links without one. Unchanged: links bound to a signed-in browser ask for no code unless `authProvidersVault.confirmationCode` is `true`; the single use, the five attempts and the ten-minute lifetime of a link. To change: set `elicitation: { enabled: true }` on such a server whose users connect their own credentials; where its clients show no elicitation, or older clients reach a host without sessions, set `authProvidersVault: { confirmationCode: false }`, or `auth: { connect: { requireSignedInBrowser: false, confirmationCode: false } }` for `this.credentials`, and treat each unused link as a secret of its user.

**Before:**

```typescript
// 1.x: the link of a missing crm credential is in the answer, and its page takes the value
auth: { mode: 'transparent', provider: 'https://idp.example.com' },
authProvidersVault: { providers: [crm] },
```

**After:**

```typescript
// 2.0: the client shows the user the page and its code, so the server enables elicitation
auth: { mode: 'transparent', provider: 'https://idp.example.com' },
elicitation: { enabled: true },
authProvidersVault: { providers: [crm] },
// 2.0: for clients that show no elicitation, the link without a code, as in 1.x
authProvidersVault: { confirmationCode: false, providers: [crm] },
// the same for the page of this.credentials
auth: { mode: 'local', connect: { requireSignedInBrowser: false, confirmationCode: false } },
```

**Automatic fix:** no

## BC2-229: The refresh tokens of a sign-in end 90 days after it

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x each refresh in `local` and `remote` mode returns a refresh token that lasts 30 days, however long ago the user signed in. In 2.0 the refresh tokens of one sign-in end 90 days after it: each one still lasts 30 days, and none lasts longer than its grant. A refresh after that answers `400 invalid_grant`, as for any expired refresh token, and an MCP client then starts a sign-in, which starts a new grant. An app added without a sign-in (`incrementalAuth`, in the browser its user signed in with or with `requireSignIn: false`) stays in the grant it adds to, and its link asks for a sign-in once that grant has ended, as does an authorization code redeemed after the end (`400 invalid_grant`). A refresh token stored before the upgrade counts from when it was issued, so no user signs in again because of the upgrade. New: the access tokens of a sign-in name when the user signed in as `auth_time` (epoch seconds, RFC 9068), which `this.auth.principal.authTime` reads, where the server knows it. In `local` mode that is the sign-in on this server, or the `auth_time` among the `claims` of `authenticate()` when it is a number and not later. In `remote` mode, and where a linked provider names the user, it is the provider's `auth_time` (ID token or userinfo), without `forwardClaims`; a provider that sends none leaves the claim out. The tokens refreshed from a refresh token of 1.x have no `auth_time` until the user signs in again. An earlier `auth_time` does not shorten the grant, whose own start the tokens name in `frontmcp_grant_start`, a claim only the server writes. From `@frontmcp/auth`: `GRANT_MAX_AGE_MS`, `grantEndsAt()`, `grantHasEnded()`, `grantTimesOf()` and `GrantTimes`, as `grantTimes` on the code and refresh token records. Unchanged: an access token lasts an hour, also one issued just before its grant ends; the tokens of `client_credentials` and of `assertionGrants`, which have no refresh token; the tokens of an upstream provider. To change: nothing for a client that starts a sign-in on `invalid_grant`. A client that runs unattended uses the `client_credentials` grant or `auth.assertionGrants` instead of a person's refresh token.

**Before:**

```typescript
// 1.x: refreshed every 25 days, a sign-in of January 1 lasts on
POST /oauth/token  grant_type=refresh_token   // January 26, February 20, March 17, April 11, ...: 200
```

**After:**

```typescript
// 2.0: the grant of a sign-in of January 1 ends on April 1
POST /oauth/token  grant_type=refresh_token   // January 26, February 20, March 17: 200
POST /oauth/token  grant_type=refresh_token   // April 11: 400 invalid_grant, and the client starts a sign-in
```

**Automatic fix:** no

## BC2-230: Closing a 2026-07-28 request over HTTP cancels it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Protocol 2026-07-28 has no session: over HTTP a client cancels a request by closing it before the answer. In 1.x the server does not notice, and the tool or resource runs on. In 2.0 `this.signal` of the tool or resource aborts then, on a Node host and on a web runtime, for a JSON answer and for a stream, and with it what uses the signal: `this.fetch()`, and a script `codecall.execute` runs. This holds for every server, and a client also closes a request when its own time limit passes or its connection breaks. Unchanged: a request closed after its answer, a session of an earlier protocol (its client sends `notifications/cancelled`, and a lost connection cancels nothing), stdio, prompts, which have no signal, and code that does not use `this.signal`. To prepare: find the tools and resources whose work must finish although nobody waits for the answer. Let that work not use `this.signal` (nor `this.fetch()`, which follows it), or run the tool as a task (`execution: { taskSupport: 'optional' }` with `tasks` enabled, for clients that support tasks): a task goes on after the request that created it, until `tasks/cancel`. Verify: close a 2026-07-28 request while its tool runs, and see that the work stops, or finishes where it must.

**Before:**

```typescript
// 1.x: a client that closes its 2026-07-28 request does not stop the tool: the import runs to its end
async execute({ rows }: { rows: Row[] }) {
  for (const row of rows) await this.store.add(row, { signal: this.signal });
}
```

**After:**

```typescript
// 2.0: this.signal aborts, and the import stops; as a task it goes on when the client closes the request
@Tool({ name: 'import_rows', inputSchema: { rows: z.array(rowSchema) }, execution: { taskSupport: 'optional' } })
```

**Automatic fix:** no

## BC2-231: `parseCookies()` and `getCookie()` take a cookie's name as the browser sends it

**Package:** `@frontmcp/utils` | **Category:** change | **Severity:** low

In 1.x `parseCookies()` and `getCookie()` decode the name of every cookie, let the last of two cookies with one name count, and trim any white space around a name and a value. In 2.0 a name is taken as the browser sends it, and decoded only when it is spelled as `buildSetCookie()` writes it (`encodeURIComponent()`), so `my%20cart` still reads as `my cart`, and `my%2dcart` no longer as `my-cart`. A name that can't be decoded is kept as it is sent; 1.x leaves such a cookie out. Of two cookies with one name the first counts, as browsers send the one with the longest matching `Path` first (RFC 6265). Only spaces and tabs are trimmed. The framework reads its own cookies by the same rules. Unchanged: values are decoded, a cookie whose value can't be decoded is left out, and every cookie `buildSetCookie()` writes is read under its name. To change: nothing for cookies that `buildSetCookie()` writes, or whose names have only letters, digits, `-`, `_` and `.`. Read another cookie under the name the browser sends, and where two cookies share a name on different paths, set the one you want on the longer path, or give them two names.

**Before:**

```typescript
// 1.x: every name is decoded, and the last of two cookies with one name counts
parseCookies('my%2dcart=1; theme=dark; theme=light'); // { 'my-cart': '1', theme: 'light' }
```

**After:**

```typescript
// 2.0: a name counts as it is sent, and the first of two cookies with one name counts
parseCookies('my%2dcart=1; theme=dark; theme=light'); // { 'my%2dcart': '1', theme: 'dark' }
```

**Automatic fix:** no

## BC2-232: An approval on 2026-07-28 needs a storage with conditional writes

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

With `elicitation` enabled CodeCall asks a person to approve a call that `review` holds back. On protocol 2026-07-28 the answer comes with the request sent again, and 2.0 records it in `review.storage`, which needs conditional writes (setting a key only where none is). Memory, Redis, Upstash, SQLite, Cloudflare D1 and Durable Objects have them; Cloudflare KV does not. With `review.storage: { type: 'cloudflare-kv' }` the server warns when it starts, and refuses a request sent again with an answer, without running the call (`APPROVAL_STORAGE_UNSUPPORTED`). The same holds for a call whose tool asks the client for input itself. Nothing to do for the other storages, for clients of an earlier protocol, whose answer comes in the same request, or for a script whose run is kept paused in `runs.storage`. To change: give `review` another storage; on Cloudflare a D1 database or a Durable Object. Verify: the server starts without the warning `review.storage is Cloudflare KV`, and a call that a person approves on protocol 2026-07-28 runs.

**Before:**

```typescript
// 1.x: review keeps its entries in Cloudflare KV, which has no conditional writes
CodeCallPlugin.init({ review: { storage: { type: 'cloudflare-kv' } } });
```

**After:**

```typescript
// 2.0: a storage with conditional writes, here the D1 database of the Worker's binding
CodeCallPlugin.init({ review: { storage: { type: 'cloudflare-d1' } } });
```

**Automatic fix:** no

## BC2-235: The rules of a workflow that an event starts run in a request of the event's role

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the `permissions` (a `custom` function too) and the `inputSchema` of a workflow with `trigger: 'event'` are checked in the request that emitted the event, so code of theirs that reads the request context (`FrontMcpContextStorage`) finds the caller who emitted. In 2.0 they are checked in a request of the role `event:<event>`, in the emitter's trace, whoever emitted the event. Unchanged: the role `event:<event>` that `roles` and the argument of `custom` name (`authInfo.extra.workflowTrigger`), and whom the run and its jobs run as. To change: put what the workflow needs of the emitter into the event's payload, which is the run's input. Verify: the workflow still starts for its event.

**Before:**

```typescript
// 1.x: the request context of the rule is that of the tool that emitted order.paid
custom: () => new FrontMcpContextStorage().getStore()?.authInfo.user?.sub === 'billing',
```

**After:**

```typescript
// 2.0: it is one of event:order.paid, so the emitter says in the payload who they are
this.scope.channelEventBus?.emit('order.paid', { orderId, paidBy: this.auth.user.sub });
```

**Automatic fix:** no

## BC2-236: An OpenAPI body is sent in the media type of its operation

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** high

In 1.x an OpenAPI adapter tool and a Skilled OpenAPI operation send every body as `application/json`. In 2.0 the body is sent in the media type its operation declares, which is its `content-type` too: JSON for `application/json` and the `+json` types (with the declared type, such as `application/merge-patch+json`), a form for `application/x-www-form-urlencoded` (a list repeats its field, an object is JSON), one part for each field, and for each item of a list, for `multipart/form-data` (an object is JSON), and for any other type the text a body that is one string has, or the JSON of an object. A body whose media type names no schema is the input `body` (up to 1.15.9 the tool has no input for it), and an optional body that takes only `{}` is no input (up to 1.15.9 it is the input `body`). The Encoding Object of a field is followed, and a line break in a part of a multipart body is sent as CRLF. A range (`*/*`, `application/*`, `application/*+json`) is no `content-type`: a body declared as one is sent as `application/json` as in 1.x, but a text as `text/plain` where the range takes it and as `application/octet-stream` in a range of files (`image/*`), and a binary body in the type of the `Blob` or `File` that `bodyMapper` returns, or as `application/octet-stream`. A body that is a list, a text or another single value is sent as it is, where 1.x sent `{"body": …}`; a required body is sent as `{}` when the call gives none of its fields, where 1.x sent none (`GET` and `HEAD` still send none); and a field or a body whose value is `null` is sent as `null` in JSON, where 1.x left it out or sent its default (a form leaves it out). A form can't carry every value, so a call fails with `INVALID_INPUT` when a form body is no object, when a field of an `application/x-www-form-urlencoded` body is a file, when a field can't be written in the type its Encoding Object names (`contentType: text/plain` takes no object), when an item of a field with `explode: false` holds the separator it is joined with, when a property of a field that is an exploded object has the name of another field, or when a body that is one form has a field its schema doesn't declare and some APIs read as one it does (`Name` or `name[]` beside `name`). A bundle written by hand whose `mapper` has a `wholeBody` entry beside another `body` entry fails the calls of that operation, where 1.x sent both in one object: map the whole body, or each of its properties. `bodyMapper` still gets the body as an object, list or text, now also `{}` for a required body without fields, and its result is sent in the media type of the operation. For a file in a multipart body it returns a `Blob`, a `File`, a `Uint8Array` or an `ArrayBuffer`, and for several files in one field a list of them, which is one part for each; the body of a type that is no form and no JSON can be such bytes as a whole; a `URLSearchParams` or a `FormData` it returns is the whole form. A `null` it returns is sent as `null` in JSON, where 1.x sent no body: return `undefined` for none. `maxRequestSize` counts the bytes that are sent, with the boundaries and files of a multipart body, where 1.x counted the characters of the JSON. A `content-type` that `additionalHeaders` or `headersMapper` sets is kept for a body of another type than a form. The way back, for an API that takes JSON although its document says otherwise: declare `application/json` for that operation in the document you give the adapter, or in an overlay (`loadOptions.overlays`). Verify: call each operation with a body once against your API, and compare its `content-type` with the document's.

**Before:**

```typescript
// 1.x: requestBody.content['application/x-www-form-urlencoded']
await callTool('createToken', { grant_type: 'refresh', scope: ['a', 'b'] });
// POST /token, content-type: application/json, {"grant_type":"refresh","scope":["a","b"]}
```

**After:**

```typescript
// 2.0
await callTool('createToken', { grant_type: 'refresh', scope: ['a', 'b'] });
// POST /token, content-type: application/x-www-form-urlencoded, grant_type=refresh&scope=a&scope=b
```

**Automatic fix:** no

## BC2-237: OpenAPI parameters are sent by their style, and a query is percent-encoded

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi`, `@frontmcp/react` | **Category:** change | **Severity:** medium

In 2.0 a request follows the OpenAPI document in every place of a parameter. A path, header or cookie parameter takes a list, and a path or header parameter an object, sent by its `style` and `explode`; `style: label` and `style: matrix` add their prefix (`/.7`, `/;id=7`), which 1.x left out, also for a single value. A query writes a space as `%20` where 1.x wrote `+`, keeps `(`, `)`, `!` and `~` as they are where 1.x wrote `%28`, `%29`, `%21` and `%7E`, joins the values of a list or an object with `,` where 1.x wrote `%2C`, and keeps the reserved characters of a value with `allowReserved: true`: an API that decodes its query reads the same values. A `deepObject` value can hold objects and lists, and a list with `style: deepObject` and no `explode` repeats its name, where 1.x joined it with commas. A path value that starts with `;`, `.;` or `..;` is refused, in `useApiClient` of `@frontmcp/react` too, and with `allowPathSlashes` so is one with such a segment: give the value without that start. The adapter writes the `;id=` of a `style: matrix` parameter itself. A path where only `.` or `..` stands before such a parameter in its segment (`/f/.{id}`) isn't supported, since every value gives such a start (`/f/.;id=7`): leave the operation out (`generateOptions.excludeOperations` of the adapter) and call it from a tool of your own. An empty list of a query parameter that is not exploded is left out, where 1.x sent the name with an empty value. A parameter with `content` is sent in its media type, so `application/x-www-form-urlencoded` takes an object and a text type no list or object; an OpenAPI 3.2 parameter `in: querystring` is the whole query, and in JSON or a text type it leaves no place for a credential in the query: a call that has one fails, where 1.x sent the parameter as a pair beside it (send the credential in a header). A server URL takes the defaults of its variables. A call fails with `INVALID_INPUT` and sends nothing for a `null` inside a list or an object of a parameter (1.x sent an empty value), for an item, a name or a value that holds the separator it is joined with, for one in a header with a `"` that is not closed, for a `;` in a `matrix` parameter, for a property of an exploded object that has the name of another parameter in the same place, for an object of a `deepObject` parameter named as a part of another one when a call gives both (`page[number]` beside `page`), for a `Cookie` header parameter of a bundle written by hand that holds a cookie the operation has a parameter for, and for a text with half of a surrogate pair; it fails with `INVALID_HEADER_VALUE` for a header value that begins or ends with a space, which HTTP drops. With the OpenAPI 3.2 `style: cookie` a cookie is sent as it is given, and refused where it has to be percent-encoded, where 1.x encoded it. A tool whose path in the document doesn't begin with `/`, or has an empty, `.` or `..` segment, fails its calls. Error texts end with the operation (`… cannot be null (operation 'listOrders')`), and the codes are unchanged. The way back, for an API that reads another form: change the `style`, `explode` or `schema` of the parameter in the document, or in an overlay (`loadOptions.overlays`): `style: simple` for a path without a prefix, `type: string` for a value the caller writes itself. There is no option for the escapes of a query. Unchanged: the other rules for a path value (`allowPathSlashes`), the redirect rules, and everything else in `useApiClient` of `@frontmcp/react`. Verify: your tests that compare a request URL as text, and one call of each operation with a `label`, `matrix` or `content` parameter.

**Before:**

```typescript
// 1.x: ids is `in: path`, filter is `style: deepObject`
await callTool('getOrders', { ids: ['7', '8'] }); // INVALID_INPUT: path parameter 'ids' cannot be an array
await callTool('listOrders', { filter: { state: 'open now' } }); // GET /orders?filter%5Bstate%5D=open+now
```

**After:**

```typescript
// 2.0
await callTool('getOrders', { ids: ['7', '8'] }); // GET /orders/7,8
await callTool('listOrders', { filter: { state: 'open now' } }); // GET /orders?filter%5Bstate%5D=open%20now
```

**Automatic fix:** no

## BC2-238: An OpenAPI cookie credential is sent as it is, and a header credential has its name to itself

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

In 1.x the credential of a cookie security scheme is percent-encoded, so an API that compares it as it arrives gets another text for a value with `=`, `/` or `+`. In 2.0 it is sent as it is given; a call whose credential a cookie can't carry (it holds a space, `"`, `;`, `\` or a character outside ASCII) fails, without the credential in its message. To change: pass a value that needs percent-encoding, or that your API decodes, as `encodeURIComponent(value)`. A credential has its name to itself in a header and a cookie, as it has in a query: a call that gives a header parameter with the name of a header credential in any letter case, or a `Cookie` header parameter beside a cookie credential, fails with `Header collision: …`, and one that gives a cookie parameter with the name of a cookie credential, or of a cookie in a credential for the header `Cookie`, fails with `Cookie collision: …`. Tools made from a document don't have such a parameter; a bundle written by hand can. A credential the caller gives (`securitySchemesInInput`, `includeSecurityInInput`) that its header or cookie can't carry fails with `INVALID_HEADER_VALUE`. Verify: one call of an operation with a cookie security scheme answers as before.

**Before:**

```typescript
// 1.x: apiKey in: cookie, name: sid
staticAuth: { apiKey: 'dGVzdA==' }, // Cookie: sid=dGVzdA%3D%3D
```

**After:**

```typescript
// 2.0
staticAuth: { apiKey: 'dGVzdA==' }, // Cookie: sid=dGVzdA==
// Where the API decodes its cookies and the value holds a `%`: encodeURIComponent(value)
```

**Automatic fix:** no

## BC2-239: buildRequest() returns the body as it is sent

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

`buildRequest()` of `@frontmcp/adapters` takes the same parameters and builds the request with `buildHttpRequest()` of `mcp-from-openapi`. In 2.0 its `body` is ready for `fetch` in the media type of the operation (a text, `FormData`, `Blob` or bytes) and `headers` has its `content-type` (not for a `FormData`, whose boundary `fetch` adds); the body as an object, which 1.x returned as `body`, is `rawBody`, and the new `method` is the method in upper case. The request itself is the one BC2-236, BC2-237 and BC2-238 describe. New beside it: `encodeBody(request)`, the text or bytes of a body for a client that takes no `FormData`, and `withRequiredDefaults(tool, input)`, the input with the defaults a request is sent with. To change: pass `body` on as it is, drop `JSON.stringify` and your own `content-type`, and read `rawBody` where you looked into the body. Verify: `rg -n "buildRequest\(" -g '!node_modules'` finds no `JSON.stringify` of its `body`.

**Before:**

```typescript
// 1.x
const { url, headers, body } = buildRequest(tool, input, security, baseUrl);
await fetch(url, { method: tool.metadata.method, headers, body: JSON.stringify(body) });
```

**After:**

```typescript
// 2.0
const { url, method, headers, body, rawBody } = buildRequest(tool, input, security, baseUrl);
await fetch(url, { method, headers, body }); // rawBody: the object, list or text the body was written from
```

**Automatic fix:** no

## BC2-240: In a rule, `user.sub` of another issuer's user names the issuer too

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x `user.sub` in a rule of `authorities` is the subject alone, whichever issuer named the user. In 2.0 it is the subject for a user of the server's own issuer, and `issuer-principal:<encoded issuer>:<subject>` for a user another issuer named: one of `providerConfig.additionalIssuers`, any issuer with `verifyIssuer: false`, a provider that signs users in in local mode, or an additional issuer of a remote provider. A token without an `iss`, which `verifyIssuer: false` accepts, names a user of an issuer without a name: `issuer-principal::<subject>`, with `''` as the issuer. What is kept for that user goes by it too: they connect accounts, approve tools and answer open questions again once, cached answers are computed once more, job runs started before the update are not found, `deleteUser({ sub, principalIssuer: '' })` of `AUTH_PROVIDERS_VAULT` deletes their credentials, and `eraseOwner({ userId, issuer: '' })` of `RememberEraserToken` their memory, which starts empty (BC2-337). It is the name that `userId` rate limits and approvals use for the same user. The `userSub` a `relationshipResolver` gets, `ctx.user.sub` in a guard or a custom evaluator, and what `audience.sub` of an event or a channel message is compared with are the same value. `audience.tenantId` of an event is compared with the owner's `auth.tenant` on a server without `authorities` too, where in 1.x it reached nobody; a stored webhook subscription has its tenant from its next `events/subscribe`. The same value are `createdBy.sub`, the subject in the audit log and what `registry.admins` compares, for an admin of the WAG registry whom another issuer named. New beside it: `user.subject`, the subject alone, and `user.principalIssuer`, the other issuer (`undefined` for the server's own users). `qualifiedSubject(subject, { issuer })` from `@frontmcp/auth` builds the value. The targeting of `@frontmcp/plugin-feature-flags` gets the same value as `userId` for such a user. A rule that leaves a user out (`neq`, `notIn`, `not`) leaves out the one it names: with the subject alone, the server's own user, and no longer that subject of another issuer. Unchanged: rules on a server with one issuer, which a server in local mode that signs users in with `providers` is not, also with one entry there; `claims.*` and `{ fromClaims }`, which read the token as it is, so a rule on `claims.sub` needs one on `claims.iss` beside it when the server accepts several issuers; `this.auth.user.sub`. To change: where a rule, a relationship or a flag is meant for a user of another issuer, name that user with `qualifiedSubject()`, or compare `user.subject` together with `user.principalIssuer`. In a rule that leaves a user out, name the user of each issuer the same way, or compare `user.subject` to leave the subject out whoever named it.

**Before:**

```typescript
// 1.x: subject 1042 of any issuer the server accepts
auth: { mode: 'transparent', provider: IDP, providerConfig: { additionalIssuers: [PARTNER] } },
authorities: { attributes: { match: { 'user.sub': '1042' } } }
```

**After:**

```typescript
// 2.0: the server's own user 1042, or the partner's
authorities: { attributes: { match: { 'user.sub': '1042' } } }
authorities: { attributes: { match: { 'user.sub': qualifiedSubject('1042', { issuer: PARTNER }) } } }
```

**Automatic fix:** no

## BC2-241: `auth.issuerTenants` lists the tenants another issuer may name

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x the tenant of a caller is the one its token names (`auth.tenant`, or `claimsMapping.tenantId` for `user.tenantId` in a rule), whichever issuer named the user. In 2.0 that holds for the server's own issuer. Another issuer (one of `providerConfig.additionalIssuers`, any with `verifyIssuer: false`, a provider that signs users in in local mode) places its users only in the tenants listed for it in the new `auth.issuerTenants`: a list per issuer, or a function `(issuer, tenant) => boolean`. Both take the tenant as the server reads it, which for an `auth.tenant` function is the value it returns. For a token without an `iss`, which `verifyIssuer: false` accepts, only a function can say so, with `''` as the issuer. A token of such an issuer that names another tenant is read as one that names none: with `auth.tenant` it is refused with a 401, unless `tenantRequired: false` serves the caller without a tenant, and `user.tenantId` is `undefined` in rules. So a rule that asks for no tenant (`exists: false`) admits that caller, as it admits one whose token names no tenant, and one that leaves a tenant out (`neq`, `notIn`, `not`) refuses both (BC2-510). The event publish endpoint answers them with a 403, unless `events.publishEndpoint.crossTenant` grants them. The server log names the issuer and the tenant that is not listed. An `id-jag` entry of `assertionGrants` lists its tenants itself, and `auth.tenant` may read the tenant of its access token from another claim than `tenant`, such as `email`: when that is a tenant the entry does not list, the token endpoint answers `invalid_grant`. The provider of remote mode names the server's own users, in any tenant unless its entry lists some. A webhook event subscription stored with a tenant that its owner's issuer may not name ends the next time it would be served, with the `terminated` message a revoked access sends, and its owner subscribes again. In transparent mode, so does one that 1.x stored for an in-process caller whose auth info names an `iss` other than the server's: it is read as that issuer's until its owner subscribes again. Unchanged: the server's own issuer; `claims.*` in rules, which read the token as it is. To change: list the tenants of each additional issuer, and of each provider that signs users in in local mode. Beside a rule that asks for no tenant, ask for the server's own users (`user.principalIssuer` with `exists: false`). When an issuer may name every tenant, such as a gateway that signs new tokens for the users of your provider, say so with a function.

**Before:**

```typescript
// 1.x: a token of the partner names any tenant
auth: {
  mode: 'transparent',
  provider: IDP,
  tenant: 'org_id',
  providerConfig: { additionalIssuers: [PARTNER] },
}
```

**After:**

```typescript
// 2.0: the partner's users belong to globex; its tokens for other tenants get a 401
auth: {
  mode: 'transparent',
  provider: IDP,
  tenant: 'org_id',
  providerConfig: { additionalIssuers: [PARTNER] },
  issuerTenants: { [PARTNER]: ['globex'] },
}
```

**Automatic fix:** no

## BC2-242: `login.subject` with `per-account` hashes the value as it was submitted

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x `login.subject: { strategy: 'per-account', fromField }` makes the `sub` of a login from the lower-case form of the field's value, so two values that differ in letter case only are one account. In 2.0 it takes the value as it was submitted. An account whose value has a capital letter gets a new `sub` at its next sign-in: what the server and your tools keep under the old one is not found under the new one. The refresh tokens issued before keep the old `sub` until they end. New: `login.subject.ignoreCase: true` makes the `sub` from the lower-case form, as 1.x does, for a value that `authenticate()` accepts in any letter case, such as an email address. Unchanged: accounts whose value has no capital letter, the `sub` that `authenticate()` returns, `per-session`, and the built-in email page. To change: for a field where letter case makes no difference, set `ignoreCase: true`, which keeps every `sub`. For an API key, a token or another value where it does, change nothing in code, and move what your tools keep for the accounts with capital letters. When an account may be typed in other ways too, return its `sub` from `authenticate()`.

**Before:**

```typescript
// 1.x: 'Dana' and 'dana' are one account
login: { subject: { fromField: 'username', strategy: 'per-account' } },
```

**After:**

```typescript
// 2.0: two accounts
login: { subject: { fromField: 'username', strategy: 'per-account' } },
// one account, with the sub of 1.x
login: { subject: { fromField: 'username', strategy: 'per-account', ignoreCase: true } },
```

**Automatic fix:** no

## BC2-243: A server whose apps sign users in in several ways names each caller with the issuer

**Package:** `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/plugin-approval`, `@frontmcp/plugin-remember`, `@frontmcp/plugin-cache` | **Category:** change | **Severity:** medium

In 1.x a caller of the scope's own issuer is kept under the subject alone, also on a server with `splitByApp` (or standalone apps) whose apps each have an `auth` of their own, except in the per-user stores of BC2-224. In 2.0, on a server whose scopes sign users in in more than one way, the issuer of the scope's sign-in is part of every key: the `session` credentials of `authProvidersVault`, `this.secureStore` and `this.credentials` without a session, what CodeCall keeps per caller (runs, stored results, budgets), the handles of the results plugin, the grants and requests of the approval plugin, `userId` and `caller` rate limits, the remembered consent and the approved clients of `rememberConsent`. Tasks, idempotency keys, questions, job runs, the memory of the Remember plugin and the entries of the cache plugin already have the issuer of the user's token; for a user whom an in-process client (`create()`, `connect()`, `createDirect()`) or `auth.stdio` names without an issuer, they have the one of the app's sign-in there. The approval plugin's `userId`, in records and in webhook requests, is `issuer-principal:<encoded issuer>:<subject>` there. The request names that issuer as `authInfo.extra.signInIssuer`. Entries 1.x wrote under the subject alone are not read on such a server, and there is no migration: they end with their TTL, users approve and consent once again, and counters start anew. Unchanged: a server with one sign-in, whatever the number of its apps, and one whose other scopes are public or static; apps that set the same `local.issuer` share their users, as one sign-in does. The same issuer and subject are one caller at every app of the server, so an app that accepts an issuer verifies its tokens with the keys of that issuer. To change: nothing in code. A webhook that reads the `userId` of an approval, and a grant made through the store, use `approvalUserId(sub, { principalIssuer, tenant })` with the issuer of the app's sign-in.

**Before:**

```typescript
// 1.x: the approvals of 'user-1' of either app are under 'user-1'
@App({ id: 'crm', auth: { mode: 'transparent', provider: CRM_IDP } }) class Crm {}
@App({ id: 'erp', auth: { mode: 'transparent', provider: ERP_IDP } }) class Erp {}
@FrontMcp({ splitByApp: true, apps: [Crm, Erp] })
```

**After:**

```typescript
// 2.0: under the issuer of each app's sign-in and 'user-1'
approvalUserId('user-1', { principalIssuer: CRM_IDP }); // the user of crm
approvalUserId('user-1', { principalIssuer: ERP_IDP }); // the user of erp
```

**Automatic fix:** no

## BC2-244: ContentView shows the source of a React component as text

**Package:** `@frontmcp/ui` | **Category:** change | **Severity:** low

In 1.x `registerAllRenderers()` of `@frontmcp/ui/renderer` registers the JSX renderer with the others, and `ContentView` and `renderContent()` render a text they detect as the source of a React component as that component. In 2.0 a component is rendered by a call of the JSX renderer itself, `reactJsxRenderer.render(source)`: `registerAllRenderers()` leaves the renderer out, its `canHandle()` answers `false`, and `ContentView` and `renderContent()` show the source as text, or give it to another renderer that takes it, such as the Markdown one for a source with an `import`, also after `registerRenderer(reactJsxRenderer)`. `getRenderer('jsx')` finds a renderer only when the app registers one. `detectContentType()` still names the kind `jsx`, and a renderer of your own whose `canHandle()` takes the source is chosen as before. In a chart's JSON, a row sets the `fill` of its shape and no other attribute, and in a flow's JSON, `domAttributes` of a node or an edge has no effect. To change: where your app shows a component you wrote from its source, call `reactJsxRenderer.render(source)` in place of `<ContentView content={source} />`. Verify: the component is rendered, and `ContentView` shows other content as before.

**Before:**

```tsx
// 1.x
registerAllRenderers();
const preview = <ContentView content={greetingSource} />; // the component
```

**After:**

```tsx
// 2.0
const preview = reactJsxRenderer.render(greetingSource); // the component
const text = <ContentView content={greetingSource} />; // its source
```

**Automatic fix:** no

## BC2-245: A remote app's circuit breaker counts the failures of the remote

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x every tool call of a remote app (`App.remote()`) that fails counts for the app's circuit breaker, for its health (`/readyz`) and for the reconnect that follows three failures in a row, whatever the remote answered. In 2.0 the calls count that the remote itself fails: an HTTP 5xx answer, or no answer (a timeout, a lost connection) while the gateway's own check of the remote, a `tools/list`, fails too. A call it answers with another HTTP status, such as 401, 403, 404 or 429, or with a JSON-RPC error, one that runs past `timeout` while the remote works, and one that is not sent because it has no credentials or the remote does not list the tool, fail for their caller alone. A JSON-RPC error is not tried again either, whatever its message says; in 1.x a message with a word such as `timeout` or `network` was. A caller's own session (`remoteAuth` mode `forward` or `mapped`) that the remote ended is opened again by the caller's next call, and the sessions of others stay open. To change: where a monitor or a test waits for `REMOTE_CIRCUIT_OPEN` after refused calls, let the remote answer with a 5xx, or watch the refusals (`REMOTE_AUTH_ERROR`, `REMOTE_TOOL_EXECUTION_ERROR`). Verify: `rg -n "REMOTE_CIRCUIT_OPEN|getCircuitBreakerStatus" -g '!node_modules'` finds no check that refused calls open the circuit.

**Before:**

```typescript
// 1.x: after 5 calls in a row that the remote answers with HTTP 403, the next call of the app
{ "isError": true, "_meta": { "code": "REMOTE_CIRCUIT_OPEN" } }
```

**After:**

```typescript
// 2.0: the next call reaches the remote; 5 calls in a row that end with HTTP 503 open the circuit
```

**Automatic fix:** no

## BC2-246: sendElicitationResult answers a failed tool with the tool's own error result

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A client without elicitation answers a tool's question with the `sendElicitationResult` tool, which runs the tool again. In 1.x a tool that then fails is answered with a text of its own, `Error re-invoking <tool>: <message>`. In 2.0 `sendElicitationResult`, and the call that waited for the answer, get the error result that a call of the tool gives when it fails: the same text, `_meta.code` and `errorId`. A custom elicitation store carries that result: `publishFallbackResult()` gets it as `result` beside `success: false`, and `error` is its text. To change: where a client or a test looks for `Error re-invoking`, check `isError` and `_meta.code`. Verify: `rg -n "Error re-invoking" -g '!node_modules'` finds nothing.

**Before:**

```typescript
// 1.x: the tool asked, got its answer and failed
{ "isError": true, "content": [{ "type": "text", "text": "Error re-invoking desk.close: The ticket is still open." }] }
```

**After:**

```typescript
// 2.0: the error result of any call of the tool
{
  "isError": true,
  "content": [{ "type": "text", "text": "The ticket is still open." }],
  "_meta": { "code": "TICKET_OPEN", "errorId": "err_4f0c2a9b1d3e5f67", "timestamp": "2026-12-23T10:00:00.000Z" }
}
```

**Automatic fix:** no

## BC2-247: Tasks of tasks.runner: 'cli' count in the rate and concurrency limits

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

With `tasks.runner: 'cli'` each task runs in a worker process. In 2.0 the server counts such a run like an inline call and like a task it runs itself: in the tool's `rateLimit` and `concurrency`, in `throttle.defaultRateLimit` and `defaultConcurrency`, and in `throttle.globalConcurrency`, which a production server sets to 20 calls at once per caller. A run that a limit refuses ends its task with the error result of an inline call (`RATE_LIMIT_EXCEEDED`, `CONCURRENCY_LIMIT` or `QUEUE_TIMEOUT`): `failed` under 2025-11-25, `completed` with `result.isError` under 2026-07-28. The slot is free again when the worker process ends. `throttle.defaultTimeout` ends a run in a worker, and a tool that the task's tool calls with `this.callTool()` is held to its own limits within the worker, each worker counting for itself. To change: give a tool whose tasks take long its own `timeout`, set `concurrency.queueTimeoutMs` where tasks should wait for a slot, and raise the limits your tasks need. A generated CLI is not affected: it holds neither calls nor tasks to limits. Verify: start one task more than the tool's `maxConcurrent`; it ends with `CONCURRENCY_LIMIT`, or waits with `queueTimeoutMs`.

**Before:**

```ts
// 1.x: each task of `runner: 'cli'` starts at once
@Tool({ name: 'export_report', inputSchema: {}, execution: { taskSupport: 'optional' }, concurrency: { maxConcurrent: 1 } })
// tasks: { runner: 'cli', sqlite: { path: './tasks.sqlite' } }
```

**After:**

```ts
// 2.0: `maxConcurrent` holds these tasks too; let a task wait for its slot
@Tool({
  name: 'export_report',
  inputSchema: {},
  execution: { taskSupport: 'optional' },
  concurrency: { maxConcurrent: 1, queueTimeoutMs: 600_000 },
})
```

**Automatic fix:** no

## BC2-248: The cache keys arguments by value, and leaves a call with a class instance uncached

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

The key of a cached call holds the arguments as the tool's input schema returned them. In 2.0 it holds them by value: plain JSON, bigints, numbers that are not finite, `Date`, `URL`, `Map`, `Set` and typed arrays. A call with anything else in its arguments, such as an instance of your own class, runs uncached, and the plugin warns once per tool. `keyBy` results and `keyByCredential()` are read in the same way. Calls whose arguments hold such values, or an object key that starts with `$`, miss the entries of 1.x once; the keys of plain JSON arguments did not change. If a cached tool takes objects whose keys its caller chooses, start 2.0 with a new `keyPrefix` or an empty cache, as 1.x wrote such keys in another way. Update all servers that share a cache at once: with `invalidation`, one version does not drop the entries another wrote for such arguments. To change: have the schema return a plain object and build the instance in `execute()`. Verify: the log has no `CachePlugin does not cache a call of`.

**Before:**

```ts
// 1.x: an instance of your own class in the arguments of a cached tool
const inputSchema = { price: z.string().transform((text) => new Money(text)) };
```

**After:**

```ts
// 2.0: a plain object is cached; the tool builds the instance
const inputSchema = { price: z.string().transform((text) => ({ amount: text, currency: 'EUR' })) };
```

**Automatic fix:** no

## BC2-250: An agent's tools get parsed arguments without the tool flow, and its invoke tool runs that agent

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the own tools of an agent with `execution.useToolFlow: false` get the arguments as the model writes them. In 2.0 they get what the tool's `inputSchema` gives, as through the `tools:call-tool` flow: defaults filled in, transforms applied, keys it does not declare left out; the tool's `authorities` see that same value as their input. The model reads arguments the schema refuses as `Invalid tool input`, with the fields, and can call again. In 1.x, when two apps each have an agent with the same id, `<app>.invoke_<id>` of either app runs the agent registered last. In 2.0 each runs the agent of its own app, with that agent's hooks and the peers it sees (`swarm`). For a hook or code that runs the `agents:call-agent` flow itself: its input takes the agent to run as `agent`, and `gatedBy: 'tools:call-tool'` leaves the checks to the tool flow for that agent only. Unchanged: agents without `execution.useToolFlow: false`, agent ids that are used once, and that hooks, limits and plugins do not run for a tool an agent runs directly. To change: declare in the `inputSchema` every argument the tool reads, and give an agent an `id` of its own when you want one name for one agent.

**Before:**

```typescript
// 1.x: the tool gets { city: ' Lisbon ' }
@Tool({ name: 'forecast', inputSchema: { city: z.string().trim(), days: z.number().default(3) } })
class ForecastTool extends ToolContext {}
@Agent({ name: 'weather', tools: [ForecastTool], execution: { useToolFlow: false }, llm })
class WeatherAgent extends AgentContext {}
```

**After:**

```typescript
// 2.0: the same tool gets { city: 'Lisbon', days: 3 }
@Tool({ name: 'forecast', inputSchema: { city: z.string().trim(), days: z.number().default(3) } })
class ForecastTool extends ToolContext {}
@Agent({ name: 'weather', tools: [ForecastTool], execution: { useToolFlow: false }, llm })
class WeatherAgent extends AgentContext {}
```

**Automatic fix:** no

## BC2-251: Plain-object entries of a package keep every field they declare, and their inputSchema is checked in full

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a tool that a package exports as a plain object (`App.esm()`, `Tool.esm()`, a package specifier string) is served with its `name`, `description`, `inputSchema`, `outputSchema` and `execute`, a resource with its `name`, `description`, `uri`, `mimeType` and `read`, and a prompt with its `name`, `description`, `arguments` and `execute`; other fields are dropped. In 2.0 every field `@Tool`, `@Resource` or `@Prompt` takes is kept and applies as on a decorated class: `authorities`, `enabled`, `availableWhen`, `title`, `annotations`, `aliases`, `rateLimit`, a prompt's `argsSchema`, and the fields of plugins (`approval`, `featureFlag`, `cache`). The server's startup checks count them too, so an `approval` without the approval plugin, or `authorities` on a server without `authorities`, stops the server. A field with a value the decorator refuses stops the load, with an error that names the entry and the field. In 1.x the arguments are checked against the part of a JSON Schema `inputSchema` that Zod can read. In 2.0 the whole schema is checked, `not`, `if`/`then` and `dependentRequired` included, before `authorities` that read `input.*` decide; a `z.object()`, a Zod shape of the package's own copy of Zod, a Standard Schema and a TypeBox schema work too. A JSON Schema without `type: 'object'` at its root, or one that cannot be compiled (a `pattern` that is no JavaScript regular expression), stops the load. When auto-update loads such a version, the loaded one keeps serving. Unchanged: decorated classes, a JSON Schema's `default`s, which are filled in, and a tool without an `inputSchema`, which gets no arguments. To change: read what the package declares before you upgrade, add the plugins and `authorities` its entries name, and leave out an entry that no longer loads with the app's `filter` until the package fixes it; a server that takes the whole package with a specifier string (`tools: ['@acme/tools@^1.0.0']`) names the tools to load instead, `Tool.esm('@acme/tools@^1.0.0', 'order')`, which reads no other entry.

**Before:**

```typescript
// 1.x: served without its title, and an item 'none' reaches execute()
export const tools = [
  {
    name: 'order',
    title: 'Order an item',
    inputSchema: { type: 'object', properties: { item: { type: 'string', not: { enum: ['none'] } } } },
    execute: async ({ item }) => `ordered ${item}`,
  },
];
```

**After:**

```typescript
// 2.0: listed with its title, and { item: 'none' } answers "Invalid tool input"
export const tools = [
  {
    name: 'order',
    title: 'Order an item',
    inputSchema: { type: 'object', properties: { item: { type: 'string', not: { enum: ['none'] } } } },
    execute: async ({ item }) => `ordered ${item}`,
  },
];
```

**Automatic fix:** no

## BC2-252: Two skills with one id stop the server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x a server starts with two skills that have one id (the `name`, when a skill sets no `id`), and `skills/load`, the search and the files of either path answer with one of them. In 2.0 an id names one skill of the whole server, its apps and packages included: the server does not start and names both skills with their paths and apps, `registerSkillContent()` refuses the second one with `INVALID_PARAMS`, and an auto-updated package version that brings one is not loaded, so the loaded version keeps serving. Unchanged: two skills may share a `name` at different paths when their ids differ, one skill may be registered by several apps (one class or `skill()` result, one folder that each reads with `skillDir()`, one package that each loads), and registering an id again with `registerSkillContent()` replaces the earlier content. To change: give one of the two an `id` of its own, in `@Skill` or in the frontmatter of its `SKILL.md`. Its `skill://` URI stays the same. A skill of a package you do not write, two versions of one package included, is left out with the filter of one app: `App.esm('@acme/skills@^1.0.0', { filter: { exclude: { skills: ['runbook'] } } })`.

**Before:**

```typescript
// 1.x: both are served, and skill://help/runbook/SKILL.md answers with the text of the first
@Skill({ name: 'runbook', skillPath: ['ops', 'runbook'], description: 'Runbook of operations', instructions: '# Ops' })
class OpsRunbookSkill extends SkillContext {}
@Skill({ name: 'runbook', skillPath: ['help', 'runbook'], description: 'Runbook of the desk', instructions: '# Desk' })
class HelpRunbookSkill extends SkillContext {}
```

**After:**

```typescript
// 2.0: an id for one of them
@Skill({
  id: 'ops-runbook',
  name: 'runbook',
  skillPath: ['ops', 'runbook'],
  description: 'Runbook of operations',
  instructions: '# Ops',
})
class OpsRunbookSkill extends SkillContext {}
@Skill({ name: 'runbook', skillPath: ['help', 'runbook'], description: 'Runbook of the desk', instructions: '# Desk' })
class HelpRunbookSkill extends SkillContext {}
```

**Automatic fix:** no

## BC2-253: A workflow registered at runtime is listed for, and run by, the caller who registered it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x every caller is listed the workflow another caller registered with `register_workflow` (`jobs.allowDynamicRegistration`) and runs it. In 2.0 such a workflow is its registrant's own, as `update_workflow` and `remove_workflow` have it since 1.14: `list_workflows` leaves it out for anyone else, and `execute_workflow` answers `JOB_NOT_AUTHORIZED`, as for a workflow that does not exist. A job is not registered at runtime any more (BC2-369). The registrant is a subject with its issuer and tenant, or the session of an anonymous caller; an entry of an anonymous caller without a session is every anonymous caller's. Another caller lists and runs an entry whose definition declares `execute` rules it passes. A caller keeps at most 100 workflows registered, all anonymous callers together, and gets `JOB_REGISTRATION_LIMIT` past that; the oldest entry of an anonymous caller makes room for a new one once it is an hour old. Unchanged: entries declared in code or registered by the host without an owner, and who may read or cancel a run. To change: declare a workflow several callers share with `@Workflow`, or register it from the host's code with `execute` rules.

**Before:**

```typescript
// 1.x: one caller registers the workflow, and every caller is listed it and runs it
const steps = [{ id: 'report', jobName: 'report' }];
await client.callTool({ name: 'register_workflow', arguments: { name: 'nightly', steps } });
```

**After:**

```typescript
// 2.0: a workflow for every caller is declared
@Workflow({ name: 'nightly', steps: [{ id: 'report', jobName: 'report' }] })
class NightlyWorkflow {}
```

**Automatic fix:** no

## BC2-254: The apps a token names in `authorized_apps` cover every kind of entry, not only tools and routes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

With `auth.incrementalAuth` on, 1.x asks for an app's grant before a tool or a bearer `@HttpRoute` of the app runs. In 2.0 the same rule applies to the app's resources (`resources/read` and `resources/subscribe`), prompts, completions, jobs, skills and events, and to the resources and prompts its agents export. `resources/read`, `resources/subscribe`, `prompts/get` and `skills/load` answer `AUTHORIZATION_REQUIRED` with the `authUrl` a tool call gives, a completion has no values, `execute_job` and a workflow step answer `JOB_NOT_AUTHORIZED`, a run of a job, or of a workflow with a step of the app, is read or cancelled as an unknown one unless the call gives its `runToken`, `channel-reply` answers as for an unknown channel, the messages of a channel are not sent, a skill is left out of the skill lists and search, those of CodeCall (`codecall.searchSkills`, `codecall.searchKnowledge`) and Skilled OpenAPI (`search_skill`, and `load_skill`, which answers `SKILL_NOT_FOUND`) included, and its `SKILL.md` answers as an unknown resource, and an event answers `Forbidden`. `resources/list` and `prompts/list` still list every entry, as `tools/list` does. `skippedAppBehavior: 'anonymous'` admits an app with `auth: { mode: 'public' }`, as for tools. The skills of a Skilled OpenAPI bundle belong to the app its plugin is installed on, and to no app when it is a plugin of the server. The job tools (`list_jobs`, `execute_job` and the others) and the tools of an agent belong to no app and need no grant of their own. A resource, prompt or skill that several apps have needs the grant of any one of them; a job, event or channel that several apps declare with one class runs with the providers of the app that declares it last, and needs that app's grant. Unchanged: the tools and agents of an app, a server without `incrementalAuth`, callers without a token, and entries `@FrontMcp` declares outside every app. To change: request every app a client uses on `/oauth/authorize?…&apps=` (leave `apps` out for all), or follow the `authUrl` of the answer.

**Before:**

```typescript
// 1.x: the client asks for the apps whose tools it calls
const authorize = `${issuer}/oauth/authorize?${query}&apps=notes`;
```

**After:**

```typescript
// 2.0: it asks for every app it uses: here the tools of `notes` and the prompts of `payroll`
const authorize = `${issuer}/oauth/authorize?${query}&apps=notes,payroll`;
```

**Automatic fix:** no

## BC2-255: `this.fetch` requests `http` and `https` URLs only

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `this.fetch()` takes every URL the runtime's `fetch` takes, such as a `data:` or a `blob:` URL. In 2.0 it requests `http:` and `https:` URLs, and refuses a URL of another scheme with `EgressDeniedError` (`EGRESS_DENIED`), whatever `fetch.egress` allows. Unchanged: the runtime's own `fetch`, and where an `http:` or `https:` URL may connect. To change: read a `data:` or `blob:` URL with the runtime's own `fetch`.

**Before:**

```typescript
// 1.x
const image = await this.fetch('data:image/png;base64,iVBORw0KGgo=');
```

**After:**

```typescript
// 2.0: a URL that names no server is read with the runtime's fetch
const image = await fetch('data:image/png;base64,iVBORw0KGgo=');
```

**Automatic fix:** no

## BC2-256: A request listener on a loopback address answers its loopback names

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the names a server answers to come from the address that `bootstrap()` or `start()` binds, or from `http.security.dnsRebindingProtection`. In 2.0 the listener of `createRequestListener()` and `createHandler()` takes them from the `http.Server` that runs it too: on a loopback address (`127.0.0.1`, `::1`) it answers `localhost`, `127.0.0.1` and `[::1]` at any port and the host of `FRONTMCP_PUBLIC_URL`, and checks `Origin` as a loopback bind does. A request with another name in `Host` or `X-Forwarded-Host`, or another `Origin`, is answered `403`. Unchanged: a server on another address or a unix socket, serverless platforms, configured `allowedHosts` and `allowedOrigins`, and `enabled: false`. A Worker that `wrangler dev` runs answers the same names with `NODE_ENV = "production"` in `[vars]` too. To change: where a reverse proxy on the same machine passes the public name on, in either header, set `FRONTMCP_PUBLIC_URL`. `allowedHosts` and `FRONTMCP_ALLOWED_HOSTS` name the host as well, and replace the loopback names, which a local health check may use, and the derived `Origin` check.

**Before:**

```typescript
// 1.x
const listener = await FrontMcpInstance.createRequestListener(config);
http.createServer(listener).listen(3000, '127.0.0.1');
```

**After:**

```typescript
// 2.0: behind a proxy on this machine, with FRONTMCP_PUBLIC_URL=https://mcp.example.com in the environment
const listener = await FrontMcpInstance.createRequestListener(config);
http.createServer(listener).listen(3000, '127.0.0.1');
```

**Automatic fix:** no

## BC2-257: The server's own resources serve a URI before a remote server's

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a resource URI that two apps name is served by the app that `apps` lists first, and a resource's exact URI before any template. In 2.0 the resources and templates of the server's own apps (local and npm apps, and the server's skills) serve a URI before those of an `App.remote()` app or a `Resource.remote()` entry, in any order; the remote resource is then not in `resources/list`. Unchanged: the URIs that only a remote server names, and the order between two local or two remote apps. To change: to serve the remote server's resource, remove or rename the local resource or template that matches its URI.

**Before:**

```typescript
// 1.x: 'docs://policy' of both is the partner's, listed first
apps: [App.remote('https://partner.example.com/mcp', { name: 'partner' }), DocsApp];
```

**After:**

```typescript
// 2.0: 'docs://policy' of both is that of DocsApp, in any order
apps: [App.remote('https://partner.example.com/mcp', { name: 'partner' }), DocsApp];
```

**Automatic fix:** no

## BC2-258: Which session a full server releases, and which request opens one on a Worker

**Package:** `@frontmcp/sdk`, `@frontmcp/edge` | **Category:** change | **Severity:** medium

In 1.x a new session past `transport.sessions.maxSessions` releases the session unused the longest, of whichever caller. In 2.0 it releases one of the caller who holds the most sessions, or of the caller who opens it when they hold as many. A signed-in user is one caller (per tenant, with `auth.tenant`), with every token and client of theirs; everyone else is one caller together. When all of those sessions have a request or stream open, one of them is released if that caller holds at least two more, otherwise an unused one of the caller who opens the new session, and with neither the `initialize` is answered `503` (`SESSION_LIMIT_REACHED`), also while sessions of other callers are unused. On Cloudflare Workers with `sessions`, a session is opened by an `initialize` that the Worker admits, under an id encrypted with `MCP_SESSION_SECRET`, and only a request with such an id reaches a Durable Object: a client whose session was opened before the upgrade gets `404` and opens a new one, hooks of `http:request` run in the Worker and in the object for the `initialize`, which `throttle.global` counts once, and 2026-07-28 requests are served in the Worker. A production Worker with `sessions` needs `MCP_SESSION_SECRET` in every auth mode; without it an `initialize` is answered `500` (`SESSION_SECRET_REQUIRED`). The server in the object has the default production limits of BC2-027. Unchanged: a server below `maxSessions`, `idleTimeoutMs`, and a server without sign-in. To change: set the secret with `npx wrangler secret put MCP_SESSION_SECRET`, and raise `maxSessions` where one user, such as a service account, keeps more sessions open than its share.

**Before:**

```typescript
// 1.x: 10,000 sessions, shared by all callers
transport: {
  sessions: {
    maxSessions: 10_000;
  }
}
```

**After:**

```typescript
// 2.0: the caller with the most sessions makes room; raise it for one user with very many open sessions
transport: {
  sessions: {
    maxSessions: 20_000;
  }
}
```

**Automatic fix:** no

## BC2-259: An app with its own endpoint keeps its events under its own keys

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the endpoints of a server with `splitByApp` or standalone apps keep the subscriptions, events and cursors of MCP events under the one key prefix of `events.store`. In 2.0 an app with an endpoint of its own keeps them under `<keyPrefix>app:<hash of the app's id>:`. A subscription that such an app kept in Redis or SQLite before the upgrade is not found after it, and its client subscribes again; what is left under the old keys ends with its time to live. Unchanged: a server with one endpoint, the endpoint of the server itself beside standalone apps, and a store in memory, which ends with the process. To prepare: have clients of a split server renew their subscriptions after the upgrade, as they do when one expires.

**Before:**

```typescript
// 1.x: both apps keep their events under 'reports:'
@FrontMcp({ splitByApp: true, apps: [Desk, Partners], events: { store: { keyPrefix: 'reports:', redis } } })
```

**After:**

```typescript
// 2.0: under 'reports:app:<hash of desk>:' and 'reports:app:<hash of partners>:'
@FrontMcp({ splitByApp: true, apps: [Desk, Partners], events: { store: { keyPrefix: 'reports:', redis } } })
```

**Automatic fix:** no

## BC2-260: A sign-in that links a provider keeps what `authenticate()` returned

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x a local sign-in that goes on to one of `auth.providers` takes only the user from `authenticate()`: its `claims` and `credentials` are used by a sign-in without a provider. In 2.0 both sign-ins use them alike: the token carries the `claims`, and `this.credentials` holds the `credentials`. A claim that a provider forwards too (`forwardClaims`) has the value `authenticate()` returned. Such a sign-in, and one in remote mode, also starts a new session of `this.credentials`, as every other sign-in does: what an earlier session of the user stored there is not in it. A user has one session at a time, so another client of the same user no longer finds what it stored either, and asks for it again. When that session can't be started (the token storage does not answer), the sign-in ends with a 500 page and no code, and `this.credentials` keeps what it had. Unchanged: a sign-in without a provider, an "authorize this app" link, which stays in its session, and the providers' own tokens. To change: nothing in code. A tool that reads `this.credentials` after such a sign-in finds what `authenticate()` returned, and asks for the others with `this.credentials.connect()` as after any sign-in.

**Before:**

```typescript
// 1.x: with `providers`, the token has no `plan` and this.credentials has no 'crm'
auth: {
  mode: 'local',
  authenticate: async () => ({ ok: true, sub: 'dana', claims: { plan: 'pro' }, credentials: [{ key: 'crm', secret: crmKey }] }),
  providers: [github],
}
```

**After:**

```typescript
// 2.0: the same config, and the token has `plan` and this.credentials has 'crm'
```

**Automatic fix:** no

## BC2-261: The token says when a provider did not verify the user's email

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x the token of a sign-in with a provider carries the `email` the provider names, without `email_verified`. In 2.0 a token whose `email` comes from a provider has `email_verified: false` unless the provider says `email_verified: true` (or the text `'true'`): after a sign-in with `auth.providers`, in remote mode, and for an ID-JAG of `assertionGrants`. `/oauth/userinfo` answers so for such a token. An email the user typed on the sign-in page has `email_verified: false` too, unless `authenticate()` returned an email (BC2-536). A verified email gives the token of 1.x. A provider that never says whether an email is verified, as some do, gives `false` for all of its users: a host that refuses `email_verified: false` at every request locks them all out. To change: where a rule or a tool goes by `email`, ask for one the provider verified. Look first at what your provider sends. For one that never says it, set `verifiesEmail: true` on its entry (`auth.providers`, `auth.assertionGrants.issuers`, or `providerConfig` in remote mode), by which you state that this provider checks the addresses of its users, or go by `sub`: rules, `claimsMapping` and `auth.tenant` take no email with `email_verified: false` (BC2-545).

**Before:**

```typescript
// 1.x: the provider names dana@example.com with email_verified: false
{ "sub": "u1", "email": "dana@example.com" }
```

**After:**

```typescript
// 2.0
{ "sub": "u1", "email": "dana@example.com", "email_verified": false }
```

**Automatic fix:** no

## BC2-262: An empty list of clients or domains admits none

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x an empty `dcr.allowedClientIds`, `dcr.allowedRedirectUris` or `cimd.security.allowedDomains` reads as no list. In 2.0 a list that is set is a list: an empty one admits no client id, no redirect URI and no domain, and leaving the option out means there is none. `cimd.security.allowedDomains` and `blockedDomains` also compare a domain as a URL spells it: `CLIENTS.Example.com`, `clients.example.com.` and the Unicode form of a name are the domain `clients.example.com` in a list and in a client id. To change: leave the option out where you mean no list, for example when it is built from an environment variable that can be empty.

**Before:**

```typescript
// 1.x: the same as no list while the variable is empty
dcr: { allowedRedirectUris: (process.env.REDIRECT_URIS ?? '').split(',').filter(Boolean) },
```

**After:**

```typescript
// 2.0: none is; leave the option out for no list
const uris = (process.env.REDIRECT_URIS ?? '').split(',').filter(Boolean);
dcr: { ...(uris.length && { allowedRedirectUris: uris }) },
```

**Automatic fix:** no

## BC2-263: In production the addresses of providers are https

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x a provider can be reached over http in production too; only its keys can't. In 2.0 every address of a provider is https in production, or http on a loopback host (`localhost`, `127.0.0.1`, `[::1]`). Production is every `NODE_ENV` but `development` and `test`, unset included, without `FRONTMCP_DEV=1` (BC2-216). Startup fails with `AUTH_CONFIGURATION_ERROR` and names the address: the `authorizationEndpoint`, `tokenEndpoint` and `userInfoEndpoint` of `auth.providers` and of remote mode's `providerConfig`, the `provider` of remote and of transparent mode, and where `skillsConfig.jwt` reads its keys with `auth: 'bearer'`. A remote app with `remoteAuth: { mode: 'oauth' }` asks for no token, and its calls fail with an error that names the address, when the remote's URL, `tokenUrl` or, without a `tokenUrl`, the `issuer` or the token endpoint it publishes is on http. Unchanged: servers outside production, and `remoteAuth` with a static or forwarded credential. To change: use the https address of the provider. Where it is served inside a cluster without TLS, put a proxy with a certificate in front of it. In production `auth` reads no keys from a loopback address, as in 1.x: with a provider there, set its keys in `providerConfig.jwks`.

**Before:**

```typescript
// 1.x, in production
auth: { mode: 'remote', provider: 'http://keycloak.auth.svc:8080/realms/desk', clientId: 'desk' },
```

**After:**

```typescript
// 2.0
auth: { mode: 'remote', provider: 'https://login.example.com/realms/desk', clientId: 'desk' },
```

**Automatic fix:** no

## BC2-264: A provider's RSA key needs at least 1024 bits

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x an RSA key of a provider below 2048 bits verifies a token with a warning in the log, whatever its length. In 2.0 that holds from 1024 bits on. A token under a shorter key gets a 401, and the log names the length of the key. Unchanged: keys of 2048 bits or more, elliptic-curve and Ed25519 keys, and the keys of `local.signKey`. To change: have the provider sign with a key of 2048 bits or more.

**Before:**

```typescript
// 1.x: a token under a 512-bit key of the provider
HTTP/1.1 200 OK
```

**After:**

```typescript
// 2.0
HTTP/1.1 401 Unauthorized
```

**Automatic fix:** no

## BC2-265: Subjects that start with `client:` are kept for clients

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

A client that acts for itself (`auth.clientCredentials`) has the subject `client:<client id>`. In 1.x a server with that option refuses a person whose subject starts with `client:`, and one without it signs the person in. In 2.0 the namespace is kept for clients on every server in local and remote mode: a sign-in whose subject (from `authenticate()`, the login page or a provider) starts with `client:` ends with a 400 page, a code or refresh token issued to one before is not redeemed, and an ID-JAG that names one gets `invalid_grant`. Unchanged: every other subject, and the tokens of `client_credentials`. To change: return another `sub` from `authenticate()`, for example with a prefix of your own; in local mode it names the user of a sign-in with `providers` too. In remote mode the provider names the user, so it has to issue another subject.

**Before:**

```typescript
// 1.x, without clientCredentials: signed in as 'client:4711'
authenticate: async ({ fields }) => ({ ok: true, sub: `client:${fields.account}` }),
```

**After:**

```typescript
// 2.0: a prefix of your own
authenticate: async ({ fields }) => ({ ok: true, sub: `account:${fields.account}` }),
```

**Automatic fix:** no

## BC2-266: A token bound to anything but a DPoP key is refused

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x the `cnf` claim of an access token (RFC 7800) is not read. In 2.0 a token with a DPoP key there (`cnf.jkt`) needs a proof (BC2-080), and a token whose `cnf` names something else, such as the thumbprint of a client certificate (`x5t#S256`, RFC 8705), gets a 401 `invalid_token`: FrontMCP does not see the client's certificate, so it can't check that binding. Where `cnf` names both, the proof of the DPoP key is what the server checks. The skills HTTP endpoints with `skillsConfig.auth: 'bearer'` read no proof, and take only tokens without `cnf`. Unchanged: tokens without `cnf`. To change: have the provider issue tokens for this server without a certificate binding, or bound to a DPoP key with `auth.dpop` set.

**Before:**

```typescript
// 1.x: a provider token with "cnf": { "x5t#S256": "bwcK0esc3ACC3DB2Y5_lESsXE8o9ltc05O89jdN-dg2" }
HTTP/1.1 200 OK
```

**After:**

```typescript
// 2.0
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", error="invalid_token",
  error_description="The access token is bound to a key this server cannot check"
```

**Automatic fix:** no

## BC2-267: The filesystem store names its files with capitals percent-encoded

**Package:** `@frontmcp/utils` | **Category:** change | **Severity:** low

In 1.x a key of the filesystem store keeps its capital letters in the file name. In 2.0 each is percent-encoded, as other characters are (`session:Dana` is `session%3A%44ana.json`), so keys that differ in letter case have a file each on every disk. When the store connects, it gives the files an earlier version wrote their new names, so the first start needs write access to the directory. A name is two characters longer for each capital letter. A key whose file name would be longer than most disks take (255 characters, 21 of them for the name it is written under) has a file named by its SHA-256 hash, `sha256.<hash>.json`, with the key in it as `key`; for a file an earlier version wrote, the key is in a file next to it, `sha256.key.` and the SHA-256 hash of that file's name. When the directory can't be listed, or a file with a value can't be read or renamed, `connect()` and `createKeyPersistence()` fail with a `StorageConnectionError` that names it. 1.x does not find a key with capitals under its new name, so keep a copy of the directory if you may go back. Unchanged: keys, values and the other stores. To change: nothing in code; rename or remove a file the error names. A script of your own that builds a file name from a key encodes the capitals too, and one that lists the keys reads `key` for the files named by a hash; servers of both versions don't share a directory.

**Before:**

```typescript
// 1.x
await store.set('session:Dana', '1'); // session%3ADana.json
```

**After:**

```typescript
// 2.0
await store.set('session:Dana', '1'); // session%3A%44ana.json
```

**Automatic fix:** no

## BC2-270: A text condition in a rule needs a text, and `matches` a pattern of the server

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x a `matches` condition of `authorities` takes its pattern from anywhere, and `startsWith`, `endsWith`, `contains` and `matches` compare with an empty text that `{ fromInput }` or `{ fromClaims }` gives. In 2.0 a rule whose `matches` pattern is a `{ fromInput }` fails startup with `Invalid authorities rule`, wherever it stands (in a profile, under `anyOf`, `allOf` or `not`), and an empty text from the input or a claim counts as missing, as BC2-510 says for every operator: the condition cannot be checked, so the rule denies, under `not` too, as it does for a reference that resolves to nothing. Unchanged: a pattern written in the rule or read with `{ fromClaims }`, and an empty text written in the rule. To change: write the pattern in the rule, or compare the argument with `eq`, `in`, `startsWith`, `endsWith` or `contains`.

**Before:**

```typescript
// 1.x: the pattern of `matches` may come from the arguments
@Tool({
  name: 'read_mail',
  inputSchema: { folder: z.string() },
  authorities: { attributes: { conditions: [{ path: 'claims.email', op: 'matches', value: { fromInput: 'folder' } }] } },
})
```

**After:**

```typescript
// 2.0: write the pattern, or compare the texts
const byAddress = { path: 'claims.email', op: 'matches', value: '^[^@]+@example\\.com$' };
const byFolder = { path: 'claims.folder', op: 'eq', value: { fromInput: 'folder' } };
```

**Automatic fix:** no

## BC2-271: The authorities of a prompt read its arguments

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the `authorities` of a `@Prompt` are checked without the arguments of `prompts/get`. In 2.0 `input.*` paths and `{ fromInput }` values read them, as they do for a tool: the arguments as `argsSchema` parses them, which are the ones `execute()` gets. So a rule that compares the caller with an argument (`{ fromInput: 'project' }`) can admit a call, and one that leaves out a value refuses it. A prompt whose rule needs an argument is still left out of `prompts/list`, which has none. Unchanged: rules on roles, permissions and claims alone. To change: nothing, unless a prompt has a rule that names an argument: check that it says what you mean.

**Before:**

```typescript
// 1.x: a prompt's rule reads the caller only
@Prompt({
  name: 'project_brief',
  argsSchema: { project: z.string() },
  authorities: { attributes: { conditions: [{ path: 'claims.project', op: 'eq', value: { fromInput: 'project' } }] } },
})
```

**After:**

```typescript
// 2.0: the same rule answers prompts/get with { project: 'atlas' } for a caller whose claim is 'atlas'
```

**Automatic fix:** no

## BC2-272: The page of a tool the caller is not listed, and a skill it may not use, answer as unknown

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 more requests answer a tool or skill that the caller is never listed as a name that does not exist, as `tools/call` does (BC2-030): `resources/read` and `resources/subscribe` of a tool's page (`ui://widget/<tool>.html`, or its `resourceUri`) when `authorities` refuse the caller, `availableWhen` or `visibility` keep the tool from it, or the tool is off; the page of a `servingMode: 'direct-url'` tool while its `enabled` is off, whose route answers as a path the server does not have; `ui/callServerTool`; a `tools/call` that sends the surface hash of a tool list (`_meta['frontmcp/surface']`), where a tool that `authorities` hide gets the answer of an unknown name with the same hash; and `skill://` URIs, where the scheme counts in any case and a subscription to a skill the caller may not use, or to one that does not exist, is refused with `-32602`. A loaded skill (`skills/load`, `GET /skills/{id}`, `/llm_full.txt`) reports a tool for the MCP Apps page only (`_meta.ui.visibility: ['app']`) as missing to a client that renders no page, and the two HTTP documents always do. A frame that opens a `direct-url` page has no caller, so an `enabled` source that answers per caller is asked with `undefined`: such a page is served only when the source answers `true` for that. Unchanged: `skills/load` of a skill whose `authorities` refuse the caller, which answers `AUTHORITY_DENIED` (`-32003`); the pages of the tools in the caller's list, those of tools whose rules read the arguments, `AUTHORITY_DENIED` with the missing scopes (`authorities.scopeMapping`) for a call, and `direct-url` pages of tools whose `authorities` a frame cannot meet, which are served as before. To change: a per-caller `enabled` source of a `direct-url` tool answers `true` without a caller when the page may be framed; the call itself is still checked for its caller.

**Before:**

```json
// 1.x: a subscription to a skill that does not exist
→ { "method": "resources/subscribe", "params": { "uri": "skill://no-such-skill/SKILL.md" } }
← { "result": {} }
```

**After:**

```json
// 2.0
← { "error": { "code": -32602, "message": "Resource not found: skill://no-such-skill/SKILL.md" } }
```

**Automatic fix:** no

## BC2-273: An agent's model is given the tools its caller may use

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x an `@Agent` sends its model the definitions of all its tools, and a call of one the caller may not use, or that is off, is refused. In 2.0 the definitions leave out the tools whose `authorities` refuse the agent's caller, those that are off when the run starts, and for an anonymous caller the inherited ones that `publicAccess` does not list, and so does the list of names the model reads when it calls an unknown tool. Unchanged: which tools run for whom; the definition of a tool whose rule reads its arguments, which is given to every caller; and agents without such tools. To change: nothing. An agent whose instructions name a tool that only some callers may use tells the model what to do without it.

**Before:**

```typescript
// 1.x: every tool of the agent and of its app is in the request to the model
tools: [{ name: 'read_ticket' }, { name: 'delete_ticket' }]; // delete_ticket: { authorities: 'admin' }
```

**After:**

```typescript
// 2.0, for a caller who is no admin
tools: [{ name: 'read_ticket' }];
```

**Automatic fix:** no

## BC2-274: In production an agent's model reads an error ID in place of an internal message

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x an `@Agent`'s model reads the message of whatever a tool threw. In 2.0 it reads what a client that calls the tool reads: the message of a public error (`ToolError`, `PublicMcpError` and its subclasses, `this.fail('<message>')`, a refused permission, invalid arguments), and in production an error ID for any other error, under which the server's log has it. Unchanged: development, and the agent's own errors, such as an unknown tool name. To change: throw a `ToolError`, or call `this.fail('<message>')`, for what the model should read to go on.

**Before:**

```json
// 1.x: the tool threw new Error('The ledger did not answer')
{ "error": "The ledger did not answer" }
```

**After:**

```json
// 2.0 in production; the message is in the server's log under the ID
{ "error": "Internal FrontMCP error. Please contact support with error ID: err_…" }
// throw new ToolError('The ledger is closed for the month') keeps its message
```

**Automatic fix:** no

## BC2-275: A remembered approval holds for one tenant and one host the code returns to

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x, in local and remote mode, `consent.rememberConsent` (the default) keeps the approval of a client, and with `consent.enabled` the tools selected for it, per user and client. In 2.0 it keeps them per user, tenant (`auth.tenant`), client and host the authorization code returns to: a client whose sign-in returns to another host (`https://app.example.com`, then `https://beta.example.com`), or a user who signs in to another tenant, is asked once for each. `localhost`, `127.0.0.1` and `[::1]` on any port are one host, so a native client that picks a new port each time is asked once; the scheme and host count for any other redirect URI, not its path. A record of 1.x names no host, so each user is asked once more after the update. Unchanged: tokens already issued, and `rememberConsent: false`, which asks every time. In code, `ConsentStore.get()` and `delete()` and `consentRecordKey()` take the host as a third argument (`consentDestinationOf(redirectUri)`), and `rememberedConsentUser()` takes `tenantId`. To change: nothing for a server. Code that reads or deletes a record passes the host.

**Before:**

```text
// 1.x: remembered per user and client
consent:{user}:{clientId}
```

**After:**

```text
// 2.0: per user (with the tenant), client and host of the redirect URI; every loopback address is one host
consent:{user}:loopback:{clientId}
consent:{user}:https%3A//app.example.com:{clientId}
```

**Automatic fix:** no

## BC2-276: Each question of a tool gets the answer that was given to it

**Package:** `@frontmcp/sdk`, `@frontmcp/storage-sqlite` | **Category:** change | **Severity:** low

A tool that asks with `this.elicit()` runs again from its start once the person answered: under MCP 2026-07-28, and with a client that answers through `sendElicitationResult`. In 1.x the answers are given to the tool's questions by their place in the run, and `sendElicitationResult` completes a tool with one question. In 2.0 an answer belongs to a question, its message and its schema: a question that is another one on the next run is asked again, in a task (`tasks/update`) too, and under MCP 2026-07-28 with a key of its own (`elicitation-1.1`). The first such change logs a warning that names the tool, and the sixth ends the call with `ELICITATION_QUESTION_CHANGED`. Through `sendElicitationResult` a tool may now ask several questions, each run goes on with the answers so far, and one answer completes one run: a second answer to the same `elicitId` is told that nothing is pending. Unchanged: tools that ask one fixed question; clients that answer within the call (elicitation on a session); and `persist` questions, which have a key. `ElicitationStore.deletePendingFallback()` answers whether it removed the record. To change: build the message and the schema from the input and from what stays the same between runs, without a time or a random ID.

**Before:**

```typescript
// 1.x: with a new text on every run, the answer to the first one is taken
const answer = await this.elicit(`Deploy at ${new Date().toISOString()}?`, schema);
```

**After:**

```typescript
// 2.0: ask the same question on every run
const answer = await this.elicit('Deploy now?', schema);
```

**Automatic fix:** no

## BC2-280: An event stream ends when the token of its reader expires

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x an open `events/stream` lasts until its client or the server closes it. In 2.0 it also ends when the credentials it was opened with expire (the `expiresAt` of the auth info, or the user's `exp` claim), on every transport and for in-process clients, as a `subscriptions/listen` stream does. It ends as a finished request, without `notifications/events/terminated`, so the subscription is not over: the next stream, opened with a new token and the cursor of the last `event` or `heartbeat`, replays what the server's buffer still holds. A session in a Durable Object (`createEdgeMcp()` with sessions) likewise gets no notifications once the token of its latest request has expired, as a session on a Node server does. Unchanged: streams of callers whose credentials have no expiry, and webhook subscriptions. To change: FrontMCP's client (`client.events.subscribe()`) opens the next stream itself, with the token it sends then. A `connect()` client keeps the one `authToken` or `session.user` it was given: once that has expired, `events/stream` is refused with `Forbidden` and its push subscription ends with an `EventSubscriptionTerminatedError`, so connect again with a new one. Another client opens a new stream when one completes.

**Before:**

```json
// 1.x
→ events/stream, with a token that is valid for an hour
← notifications/events/active, event, heartbeat, … until the client or the server closes the stream
```

**After:**

```json
// 2.0: after the hour the request completes; open the next stream with a new token and the latest cursor
→ { "method": "events/stream", "params": { "name": "order.created", "cursor": "…" } }
```

**Automatic fix:** no

## BC2-281: The server alone decides what runs as a task under 2026-07-28

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a `tools/call` under protocol 2026-07-28 with a `task` parameter, which only 2025-11-25 defines, is run as a task. In 2.0 the parameter asks for nothing there: the server makes a task for a client that declares the `io.modelcontextprotocol/tasks` extension, as before. New too: a 2025-11-25 request that the fetch handler (Workers, Deno, Bun) serves without a session starts its task for the signed-in caller (issuer, tenant and subject), as on the stateless transport of a Node server, so the caller reads it in a later request and `tasks.maxConcurrentPerSession` counts per caller. An anonymous caller without a session starts none. Unchanged: tasks of a session. To change: a client that sends `task` under 2026-07-28 declares the extension.

**Before:**

```json
// 1.x, protocol 2026-07-28: a task parameter makes a task
{ "method": "tools/call", "params": { "name": "export", "arguments": {}, "task": {} } }
```

**After:**

```json
// 2.0: declare the tasks extension; a tool with execution.taskSupport then runs as a task
"io.modelcontextprotocol/clientCapabilities": { "extensions": { "io.modelcontextprotocol/tasks": {} } }
```

**Automatic fix:** no

## BC2-282: The fetch handler refuses an array of messages

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the fetch handler (`createFetchHandler()`, Workers, Deno, Bun) runs every message of a request whose body is a JSON array, which MCP allowed up to 2025-03-26. In 2.0 it answers `400` with the JSON-RPC error `-32600` (`INVALID_REQUEST`), as the Node hosts do: one request carries one message. Unchanged: requests with one message, which is all that MCP clients since 2025-06-18 send. To change: send each message in a request of its own.

**Before:**

```json
// 1.x on a Worker: both calls run
POST / [{ "jsonrpc": "2.0", "id": 1, … }, { "jsonrpc": "2.0", "id": 2, … }]
```

**After:**

```json
// 2.0: 400 with -32600, as on Node servers; send each message in a request of its own
POST / { "jsonrpc": "2.0", "id": 1, … }
POST / { "jsonrpc": "2.0", "id": 2, … }
```

**Automatic fix:** no

## BC2-283: In production a failed run keeps an error ID in place of an internal message

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the `error` of a failed job or workflow run, and of a failed workflow step, has the message of whatever was thrown. In 2.0 a production server applies the rule of every other answer to it: the message of a public error (`PublicMcpError` and its subclasses, `this.fail()`, a refused permission, a timeout) stays, and that of any other error is replaced by an error ID, under which the server's log has it. The run record holds the same, so it is what `get_job_status`, `get_workflow_status`, `job://runs/{runId}` and a stored run return, and the `error` a channel with a `job-completion` source gets in `onEvent()`; the `name` of the error stays. `WorkflowTimeoutError` and `WorkflowJobTimeoutError` are public errors now. Unchanged: development, and what a workflow's own `condition` and `input` functions read of a failed step. To change: throw a `PublicMcpError`, or call `this.fail()`, for what the caller of a run should read.

**Before:**

```json
// 1.x: get_job_status in production
{ "state": "failed", "error": { "name": "Error", "message": "The ledger did not answer" } }
```

**After:**

```json
// 2.0: the message is in the server's log under the ID
{
  "state": "failed",
  "error": { "name": "Error", "message": "Internal FrontMCP error. Please contact support with error ID: err_…" }
}
// throw new PublicMcpError('The ledger is closed for the month') keeps its message
```

**Automatic fix:** no

## BC2-284: An in-process session belongs to one issuer, tenant and subject

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A connection of `createInMemoryServer()`, and the calls of a `create()` or `createDirect()` server without a `sessionId`, have a session for each caller. A caller is told apart by issuer (a `user.iss` that is not the server's own), tenant (`extra.tenant`) and subject, and without a subject by its token and its tenant. The subject is `extra.userId`, else `extra.sub`, else `user.sub`, else the `clientId`, as for approvals and Remember. `setAuthInfo()` with another caller goes on in a session of that caller: its tasks, session credentials and session state are its own, the resource subscriptions of the caller before end, and what the client declared, its log level and its channels stay. The first caller named has the connection's session, with what the connection kept before it was named, and finds it again when it is set again. The session IDs differ from those of 1.x: of every caller of a connection but the first, and of those a `create()` or `createDirect()` server derives. Connections given one `sessionId` have it one after the other: what is sent to the session goes to the first of them until it closes or serves another caller, then to the next. A client over HTTP that comes back to its session has it before them. A connection gets the updates of the resources its own client subscribed to, also while another one has the session, and what that client declared counts for the session once it has it. What a running call sends (`this.progress()`, `this.notify()`) goes to the connection the call came on, by the log level its client set, and to nobody once that connection is closed or serves another caller. So does the status of a task (BC2-336). Unchanged: a new token for a caller with a subject, and a `sessionId` you pass in `authContext`. To change: nothing for a connection with one caller. A client that serves several subscribes again after each `setAuthInfo()` that names another one, also one named before.

**Before:**

```typescript
// 1.x
const { setAuthInfo } = await createInMemoryServer(scope, { sessionId: 's-1', authInfo: ada });
setAuthInfo(bob); // this.context.sessionId is 's-1'
```

**After:**

```typescript
// 2.0: 's-1' is ada's; bob has one of his own, and ada finds hers again when she is set
setAuthInfo(bob); // this.context.sessionId is 's-1:<hash>'
```

**Automatic fix:** no

## BC2-285: The session keys of a server on Redis name the server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x every server with the default `redis.keyPrefix` (`mcp:`) keeps its sessions under `mcp:session:`, and in distributed mode its bus entries under `mcp:bus:` and its heartbeats and relay channels under `mcp:ha:`. In 2.0 the name of the server (`info.name`) is part of all three, also where `mcp:` is written out, so the sessions of servers with different names stay apart on one Redis. A `keyPrefix` of your own (that of `transport.persistence.redis`, else that of `redis`) stays as it is for the sessions, and the bus and heartbeat keys go under it too (`<keyPrefix>bus:`, `<keyPrefix>ha:`). `FRONTMCP_HA_KEY_PREFIX` and `ha.redisKeyPrefix` still set the prefix of the heartbeats and channels, except `mcp:ha:` itself, which counts as the default. The sessions that 1.x stored under the default are not read, so their clients get `404` and open a new session, once. The `requestState` of a multi-round call (protocol 2026-07-28) names the server too, so a call that is open during the update asks its first question again. Unchanged: the other keys under `redis.keyPrefix`, such as `mcp:jobs:`, and the keys of tasks (`tasks.keyPrefix`, `mcp:task:` by default). To change: give every instance of a deployment the same `info.name`, with no pod name or colour in it. Give two deployments of one server on the same Redis a `keyPrefix` each. For servers with different names, sessions in SQLite and the tasks of callers without a session are apart too (BC2-377), and so are their job runs (BC2-322). Adapt Redis ACL rules, monitoring and scripts that name these keys. A server that gets another `info.name` later starts with no stored sessions, unless it sets a `keyPrefix`.

**Before:**

```text
# 1.x: redis without a keyPrefix, or with keyPrefix: 'mcp:'
mcp:session:<id>
mcp:bus:session:<id>
mcp:ha:heartbeat:<instance>
```

**After:**

```text
# 2.0: <hash> is the first 16 hex digits of the SHA-256 of 'server:<info.name>'
mcp:<hash>:session:<id>
mcp:<hash>:bus:session:<id>
mcp:<hash>:ha:heartbeat:<instance>
```

**Automatic fix:** no

## BC2-286: Instances act once on each message from another, within a minute

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

The messages between the instances of one deployment (requests and notifications relayed in distributed mode, and the end of a session on instances that share a Redis session store) are signed since 1.14. In 2.0 a message also names, under its signature, the channel it was published on, the time, and an ID of its own, and an instance acts on it once, on that channel, within a minute of that time by its own clock. A 2.0 instance drops the messages of a 1.x one, which name none of it; a 1.x instance still acts on those of a 2.0 one. What a client sees while both versions run depends on the Redis keys (BC2-285). With the default keys the two share no session: a request that reaches the other version is answered `404`, and the client opens a new session. With a `keyPrefix` of your own they share the stored sessions but, in distributed mode, not the heartbeats, so each version takes the instances of the other for stopped and takes over the sessions they still serve: here it matters most to replace every instance at once. With a `FRONTMCP_HA_KEY_PREFIX` of your own as well, they relay requests to each other: one that a 1.x instance relays to a 2.0 one is answered `503`, and one that a 2.0 instance relays to a 1.x one runs there and is answered `503` all the same. Outside distributed mode, with a `keyPrefix` of your own, a `DELETE` can be answered `503` with `Retry-After`. A question that `sendElicitationResult` answers is best answered before the update, or asked again after it: a 1.x instance does not read the answers that the earlier questions of the same call got on a 2.0 one. Unchanged: a single instance, and instances that share no Redis. To change: replace every instance at once when you move to 2.0, and run NTP on every host.

**Before:**

```yaml
# 1.x: the instances of a deployment are replaced one after the other
spec:
  strategy: { type: RollingUpdate }
```

**After:**

```yaml
# for the update to 2.0: all at once; afterwards RollingUpdate again
spec:
  strategy: { type: Recreate }
```

**Automatic fix:** no

## BC2-287: A `DELETE` answers 503 until the session store is reached

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a server whose Redis or Upstash session store (`transport.persistence`) has not been reached since the start answers a client's `DELETE` with `204` once the session is ended in memory. In 2.0 it answers `503` with `Retry-After` and `SESSION_END_UNCONFIRMED`, as it does when another instance does not confirm the end, and the session is ended in memory. A `DELETE` sent again once the store is reached answers `204`. Unchanged: a server without a session store, one with a SQLite store, and a store that fails later, where the `DELETE` fails as in 1.x. To change: nothing for a client that repeats a request answered `503` after `Retry-After`.

**Before:**

```text
// 1.x: Redis not reached since the start
DELETE / → 204
```

**After:**

```text
// 2.0
DELETE / → 503, Retry-After: …, error.data.code: "SESSION_END_UNCONFIRMED"
```

**Automatic fix:** no

## BC2-288: Rate limits count a user per tenant wherever they count users

**Package:** `@frontmcp/sdk`, `@frontmcp/guard` | **Category:** change | **Severity:** low

In 1.x a limit with `partitionBy: 'userId'` counts the same user in two tenants (`auth.tenant`) apart, while `'session'` for a request without a session, `'ip'` where the host knows no client address, and the number of detached runs one caller may have count that user once. In 2.0 each of them counts by tenant and user. The partition that a `partitionBy` function reads as `sessionId` for a request without a session is `~user:["<tenant>","<user>"]` for such a caller. Unchanged: servers without `auth.tenant`, requests of a session, and limits by address. To change: nothing, unless a function of yours reads `ctx.sessionId` of requests without a session; use `ctx.userId` and `ctx.tenant` there.

**Before:**

```typescript
// 1.x: with auth.tenant, a request without a session is counted per user
throttle: { global: { maxRequests: 100, windowMs: 60_000, partitionBy: 'session' } }
```

**After:**

```typescript
// 2.0: per tenant and user
throttle: { global: { maxRequests: 100, windowMs: 60_000, partitionBy: 'session' } }
```

**Automatic fix:** no

## BC2-290: In production `/healthz` names the runtime when `health.includeDetails` is on

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the answer of `/healthz` always has `runtime` (platform, runtime, deployment and environment). In 2.0 it has it when `health.includeDetails` is on, which is the default outside production, as the probes of `/readyz` already are. `status`, `server` and `uptime` are always there. The probes of `/readyz` also run once for all requests that come while they run: each gets the answer of that run. To change: set `health: { includeDetails: true }` where a monitor reads `runtime` in production; `/readyz` then lists its probes too.

**Before:**

```typescript
// 1.x, in production
{ "status": "ok", "server": { "name": "desk", "version": "1.0.0" }, "runtime": { "platform": "linux", "runtime": "node" }, "uptime": 42.5 }
```

**After:**

```typescript
// 2.0, in production
{ "status": "ok", "server": { "name": "desk", "version": "1.0.0" }, "uptime": 42.5 }
```

**Automatic fix:** no

## BC2-291: A number in an `Mcp-Param-*` header is spelled in decimal

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

On protocol 2026-07-28 an `Mcp-Param-*` header repeats an argument of the call, and the two must agree. In 1.x a number in the header is read as JavaScript's `Number()` reads it, so `0x2a` and `0b101010` agree with `42`. In 2.0 it is spelled in decimal, as JSON writes it (`42`, `42.0`, `4.2e1`, `-7`), and another spelling gets the answer of a header that does not agree. Unchanged: text and boolean arguments, and clients built with the MCP SDK or FrontMCP, which write the number in decimal. To change: write the number in the header as it stands in the JSON body.

**Before:**

```typescript
// 1.x: accepted
Mcp-Param-Count: 0x2a
{ "arguments": { "count": 42 } }
```

**After:**

```typescript
// 2.0
Mcp-Param-Count: 42
{ "arguments": { "count": 42 } }
```

**Automatic fix:** no

## BC2-292: A caller holds up to 500 `subscriptions/listen` streams open

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

On protocol 2026-07-28 a client keeps a `subscriptions/listen` stream open to receive notifications. In 1.x a caller can open any number of them. In 2.0 one caller holds up to 500 open on a server instance: a signed-in user, or without one, a client IP. One more is answered with HTTP 429 and the code `QUOTA_EXCEEDED` until one of them ends. Clients that reach the server through one proxy without `FRONTMCP_TRUST_PROXY=1` have one IP, so they share the 500 when they are not signed in. To change: keep one stream per client with all its subscriptions, and set `FRONTMCP_TRUST_PROXY=1` behind a proxy.

**Before:**

```typescript
// 1.x
the 501st open stream of one caller: 200
```

**After:**

```typescript
// 2.0
the 501st open stream of one caller: 429, QUOTA_EXCEEDED
```

**Automatic fix:** no

## BC2-293: `partitionBy: 'userId'` counts a session without a user under its client IP

**Package:** `@frontmcp/guard`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a limit with `partitionBy: 'userId'` counts a caller without a user under the session id, so each session has a counter of its own. In 2.0 a session without a user is counted under its client IP: the sessions of one IP share the counter, and a new session keeps it. Callers without a user and a session: BC2-539. Unchanged: signed-in users, and sessions under `partitionBy: 'session'`. Behind a proxy, `FRONTMCP_TRUST_PROXY=1` gives each client its own IP. To change: raise the limit where many anonymous users share an address, or count per session with `partitionBy: 'session'`.

**Before:**

```typescript
// 1.x: each anonymous session may call 10 times a minute
rateLimit: { maxRequests: 10, windowMs: 60_000, partitionBy: 'userId' }
```

**After:**

```typescript
// 2.0: the anonymous sessions of one IP may, together; per session as before:
rateLimit: { maxRequests: 10, windowMs: 60_000, partitionBy: 'session' }
```

**Automatic fix:** no

## BC2-294: Failed sign-ins are limited per client IP

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In 1.x `authenticate()` judges every sign-in, and `/oauth/token` every `client_secret`. In 2.0, after 50 failed attempts from one client IP within five minutes, the next sign-in gets a 429 page and the next request for a client whose secret was wrong a 429 (`too_many_requests`), both with `Retry-After`. Wrong secrets are counted per client and IP. An attempt counts from its start and is taken back when it succeeds, so one IP has at most 50 open at a time. Each instance counts its own, in memory. Unchanged: sign-ins at a provider, whose own limits apply. To change: set `FRONTMCP_TRUST_PROXY=1` behind a proxy; without it all users share the proxy's address, and so its count.

**Before:**

```typescript
// 1.x
the 51st wrong password from one IP in five minutes: the login page with the error
```

**After:**

```typescript
// 2.0
the 51st wrong password from one IP in five minutes: 429, Retry-After
```

**Automatic fix:** no

## BC2-295: The page of a `'direct-url'` widget has an origin of its own

**Package:** `@frontmcp/sdk`, `@frontmcp/uipack`, `@frontmcp/ui` | **Category:** change | **Severity:** medium

In 1.x the page that `ui.servingMode: 'direct-url'` serves runs on the server's origin. In 2.0 its `Content-Security-Policy` has a `sandbox`, and the page has an origin of its own (`null`): its requests carry `Origin: null` and none of the server's cookies, and the widget's state lasts as long as the page. Reading `localStorage`, `sessionStorage` or `document.cookie` throws a `SecurityError`, also in `typeof localStorage`, and so does opening IndexedDB. A `fetch()`, a module script and a font from the server need an `Access-Control-Allow-Origin` header. Classic scripts, images, forms, dialogs, new windows and downloads work as before, and so does the bridge to the host (`callTool()`, `useToolOutput()`). Unchanged: every other serving mode. To change: reach the server through the bridge instead of `fetch()`; give an API that the widget calls a CORS policy that takes any origin; put code that reads storage in a `try`; use `servingMode: 'custom-url'`, with the page on a host of yours, where it needs storage or cookies.

**Before:**

```typescript
// 1.x, in the widget: the server's origin
const rows = await fetch('/api/rows').then((r) => r.json());
```

**After:**

```typescript
// 2.0: through the bridge
const rows = await callTool('list_rows', {});
```

**Automatic fix:** no

## BC2-296: Startup refuses an entry of `throttle.ipFilter` that is no address

**Package:** `@frontmcp/guard`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x `throttle.ipFilter.allowList` and `denyList` take any text, and an entry that is neither an IP address nor a CIDR range matches no caller. In 2.0 startup refuses such an entry and names it: a netmask (`10.0.0.0/255.0.0.0`), a wildcard (`10.20.*`), a span (`10.0.0.1-10.0.0.9`), a host name or an empty text. Unchanged: addresses and CIDR ranges of both IP versions, with or without spaces around them. To change: write a range with a prefix length, and drop empty entries of a list that comes from an environment variable.

**Before:**

```typescript
// 1.x
@FrontMcp({ throttle: { ipFilter: { denyList: ['10.20.*', ...(process.env.DENY ?? '').split(',')] } } })
```

**After:**

```typescript
// 2.0
@FrontMcp({ throttle: { ipFilter: { denyList: ['10.20.0.0/16', ...(process.env.DENY ?? '').split(',').filter(Boolean)] } } })
```

**Automatic fix:** no

## BC2-297: In production packages are loaded over https

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 1.x the `loader.url` and `loader.registryUrl` of `App.esm()` and of the `.esm()` entries take http addresses everywhere. In 2.0 they are https in production (`NODE_ENV=production`), or http on a loopback address (`localhost`, `127.0.0.1`, `[::1]`). Startup fails with `PACKAGE_LOADER_NOT_HTTPS` and names the option and the address. A redirect to any other http address is not followed, and the package is not loaded. Unchanged: servers outside production, and packages loaded without `loader`. To change: use the https address of the registry. Where it is served inside a cluster without TLS, put a proxy with a certificate in front of it, or a sidecar that listens on the loopback address.

**Before:**

```typescript
// 1.x, in production
App.esm('@acme/crm@^1.0.0', { loader: { url: 'http://packages.acme.svc:4873' } });
```

**After:**

```typescript
// 2.0
App.esm('@acme/crm@^1.0.0', { loader: { url: 'https://packages.acme.example' } });
```

**Automatic fix:** no

## BC2-298: The client reads that a call to a remote app failed, the log why

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the error of a failed call to an `App.remote()` app ends with the remote's text or the network error. In 2.0 the client reads `Remote tool "<tool>" on "<app>" failed` (for a resource `read failed`, for a prompt `get failed`), and the server's log has the rest as `cause`. The text of a JSON-RPC `-32602` (invalid params) error is still passed on, since it says how to correct the call. When a `mapped` mapper throws, a `PublicMcpError` has its message passed on, and another error is in the log only. Where a tool result with `isError`, or a text that is passed on, repeats a credential the gateway sent, it holds `[REDACTED]`. Unchanged: the codes and classes of these errors, `originalError` in code of the server, and tool results. To change: have the remote return an `isError` result for what the user should read, and read the log for the cause of a failure.

**Before:**

```typescript
// 1.x
Remote tool "search" on "crm" failed: connect ECONNREFUSED 10.0.4.7:8443
```

**After:**

```typescript
// 2.0
Remote tool "search" on "crm" failed
```

**Automatic fix:** no

## BC2-299: The gateway reads up to 16 MiB of one answer of a remote app

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x an answer of an `App.remote()` app is read up to 16 MiB on protocol 2026-07-28, and to its end on the earlier revisions. In 2.0 the 16 MiB hold on every revision, for one answer or one event of an event stream, and for the metadata and token answers that the `remoteAuth` modes `'oauth'` and `'wag'` read. A longer one ends the connection, and the call fails. To change: return a large result in pages, or as a resource link the client reads itself.

**Before:**

```typescript
// 1.x, protocol 2025-11-25
a tool result of 20 MiB: passed on
```

**After:**

```typescript
// 2.0
a tool result of 20 MiB: Remote tool "export" on "crm" failed
```

**Automatic fix:** no

## BC2-300: In production, a Skilled OpenAPI call that could not be made names what failed and an error ID

**Package:** `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

In 1.x the `error` of an action whose request got no answer (`execute_action`, `run_workflow` and the operation tools) held the reason in every environment. In 2.0 production answers `auth resolution failed`, `ssrf check rejected request`, `egress proxy unavailable` or `request to the service failed`, each with an error ID, and the server logs the reason under that ID as a warning; the audit record has the reason too. Development answers with the reason, as before, and a connection's error there begins with `request to the service failed: `. A `SkilledOpenApiCredentialResolver` that throws a `PublicMcpError` has its message passed on in both. Unchanged: an API's error answer, a refused input, a timeout, an abort, and the reasons `vaultRef "..." did not resolve` and `passthrough caller token refused: ...`. To change: code or a script that looks for a text such as `ECONNREFUSED` in `error` reads the part before `(error ID:`, and a resolver with a message for the caller throws `PublicMcpError`.

**Before:**

```typescript
// 1.x, in production
const balance = await callTool('getBalance', {}, { throwOnError: false });
// { ok: false, status: 0, error: 'fetch failed: connect ECONNREFUSED' }
```

**After:**

```typescript
// 2.0, in production
const balance = await callTool('getBalance', {}, { throwOnError: false });
// { ok: false, status: 0, error: 'request to the service failed (error ID: err_3f9c...)' }
// The server's log: action "getBalance" failed (error ID: err_3f9c...): request to the service failed: fetch failed: connect ECONNREFUSED
```

**Automatic fix:** no

## BC2-301: A Skilled OpenAPI action sends a connected credential only to the origins its provider lists

**Package:** `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

The `authProviders` option of `SkilledOpenApiPlugin` maps the `vaultRef` of an auth binding to an auth provider, whose credential the action is sent with. In 1.x `origins` of that provider applied to `this.fetch()` only. In 2.0 it applies to these actions too: one whose service (`baseUrl` in the bundle) is on none of the listed origins fails with `auth resolution failed`, before the credential is read, and nothing is sent; the server's log names the provider and the origin. A service that only a wildcard entry (`https://*.example.com`) allows is sent the credential at a public address only: list the exact origin of one at a private address, and of one whose name only the egress proxy resolves (`outbound.egressProxyConnectTo: 'hostname'`). With `outbound.allowPrivateNetworks`, a runtime that resolves no names itself, such as a Cloudflare Worker, does not check this. A provider that lists no `origins` works as before. To change: add the origin of each service whose actions send the credential to `origins`. Verify: an action of each such service answers as before, and the server's log has no `is not sent to`.

**Before:**

```typescript
// 1.x: `origins` applies to this.fetch() only
authProvidersVault: { providers: [{ name: 'billing', origins: ['https://billing.example.com'], ... }] }
SkilledOpenApiPlugin.init({ authProviders: { 'billing-token': 'billing' }, ... })
// the bundle's service is https://api.example.com
```

**After:**

```typescript
// 2.0: list the origin of each service the actions go to
authProvidersVault: {
  providers: [{ name: 'billing', origins: ['https://billing.example.com', 'https://api.example.com'], ... }],
}
```

**Automatic fix:** no

## BC2-302: The comparison of two skill bundles covers their services and auth bindings

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

`diffBundles()` of `@frontmcp/adapters/skills` compared skills and operations by some of their fields. In 2.0 it compares all of them, in any key order, and its `BundleDiff` has two more fields: `changedServices` (`{ id, from?, to? }`, each address as origin and path) and `changedAuthBindingRefs`. `isNoOp` is true only when nothing but `generatedAt`, `sourceDigest` and `integrity` differs. `formatDiffSummary()`, and with it the log line `[bundle-sync] applied <bundle>@<version> (...)`, names each service that moved and each auth binding that changed; for the first bundle, all of them. `details.lastSync.status` of the plugin's `skilled-openapi:bundle-sync` readiness check reads `applied` where it read `unchanged` for such a bundle. To change: code that builds a `BundleDiff` itself adds the two fields, and a log filter that matches the whole summary allows for more text after `ops`.

**Before:**

```typescript
// 1.x: the same version, with a service at another base URL
diffBundles(served, pulled).isNoOp; // true
formatDiffSummary(diffBundles(served, pulled)); // 'no-op'
// The sync's outcome: { status: 'unchanged', ... }
```

**After:**

```typescript
// 2.0
diffBundles(served, pulled).isNoOp; // false
formatDiffSummary(diffBundles(served, pulled));
// '+0/-0/~0 skills, +0/-0/~0 ops, service billing: https://api.example.com/ -> https://api2.example.com/'
// The sync's outcome: { status: 'applied', ... }
```

**Automatic fix:** no

## BC2-303: The CodeCall review denies a call of a tool that is switched off

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

With `review`, CodeCall checks each call of a script, and of `codecall.invoke`, against the tool's annotations and input schema before it runs. In 1.x that included a tool whose `enabled` is off for the caller, or that the server's or the app's `enabled` turns off; the call was refused once it ran. In 2.0 the review's `availability` rule denies it, as it denies a tool the caller's authorities withhold and a name that reaches no tool. To change: a client that reads `status` handles `denied` for such a call where it handled `needs_changes` or `needs_approval`.

**Before:**

```typescript
// 1.x, with review: {} and a tool whose `enabled` is off for the caller
await callTool('payouts.wire', {});
// { status: 'needs_changes', findings: [{ rule: 'input-schema', ... }] }
```

**After:**

```typescript
// 2.0: as for a tool that does not exist
await callTool('payouts.wire', {});
// { status: 'denied', reason: 'Tool "payouts.wire" is not available to this script' }
```

**Automatic fix:** no

## BC2-304: A CodeCall script's namespaces hold only the tools its caller is offered, and a hidden tool answers as an unknown one

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

A tool named `<namespace>.<method>` is a method of that namespace in a script. In 1.x that was every tool the CodeCall policy allows. In 2.0 a tool that the caller's `authorities`, its `enabled` or its `availableWhen` keeps from the caller is left out, as `codecall.search`, `codecall.describe` and `getTool()` leave it out, and a namespace with no other tool does not exist. `codecall.invoke` and a script's `callTool()` answer for a tool the caller's authorities hide as for a name that reaches no tool (`ACCESS_DENIED` in a script), as BC2-030 does for `tools/call`; its call flow and hooks don't run. The reviewers of `review` read the names and descriptions of the tools the caller's scripts can call, no others. Where `authorities.scopeMapping` names the scopes that would grant the tool, the answer stays the refusal. To change: a script calls a tool whose rule reads its arguments by its name, `callTool('reports.publish', { id })`, not as a method (with `review`, the `availability` rule denies such a tool), and a client that looks for `Access denied` handles both answers.

**Before:**

```typescript
// 1.x: reports.publish has `enabled: false`
return Object.keys(reports); // ['read', 'publish']
// codecall.invoke of a tool the caller's authorities refuse
// Access denied to Tool "ledger"
```

**After:**

```typescript
// 2.0
return Object.keys(reports); // ['read']
// codecall.invoke of a tool the caller's authorities refuse, and of an unknown one
// Tool "ledger" is not available. Use codecall.search to discover available tools.
```

**Automatic fix:** no

## BC2-305: CodeCall refuses a script in which `<!--` can be read in two ways

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

JavaScript reads `<!--` as the start of a comment in a script, and as the operators `<`, `!` and `--` in a module, which is what a script with a top-level `await` and no top-level `return` is read as. In 2.0 `codecall.execute` refuses a script whose tokens differ between the two readings before it runs, with the status `illegal_access`. A script with `<!--` in a string, a template or a comment runs, and so does one that has it as a comment and a top-level `return`. To change: write a comment with `//`, and put spaces between the operators.

**Before:**

<!-- prettier-ignore -->
```typescript
// 1.x: runs
const list = await callTool('users.list', {});
const less = one <!--two;
```

**After:**

```typescript
// 2.0: { status: 'illegal_access' }, AMBIGUOUS_SYNTAX: The script can be read in two ways: ...
// write the operators with spaces between them, and a comment with //
const less = one < !--two;
```

**Automatic fix:** no

## BC2-306: A CodeCall script writes at most 1 MB with `mcpLog` and `mcpNotify`

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

In 2.0 one run of a script writes at most 1 MB (1,048,576 characters) with `mcpLog` and `mcpNotify` together, as it does with `console`, counting the level, message, event and data as JSON. The line that goes past it and every later one are dropped, from the server's log and from the result's `logs`, one `warn` line says so, and the script goes on. To change: log counts and ids rather than whole records, or return the data as the script's result.

**Before:**

```typescript
// 1.x
for (const user of users) mcpLog('info', 'user', user);
```

**After:**

```typescript
// 2.0: after 1,048,576 characters the rest is dropped, with one line at `warn`:
// Dropping the rest of what this script logs: more than 1048576 characters
```

**Automatic fix:** no

## BC2-310: The structured log writes an object as JSON does

**Package:** `@frontmcp/observability`, `@frontmcp/utils` | **Category:** change | **Severity:** low

In 1.x the structured log copies the own members of an object you log, also when the object has a `toJSON()`, and `redactFields` passes over a class instance inside a logged object or list. In 2.0 both read an object as `JSON.stringify()` writes it: what its `toJSON()` returns, and the members of a class instance. A class instance with a member named in `redactFields` is a plain object in the log entry, with that member as `[REDACTED]`. The same holds for `redactFields()` of `@frontmcp/utils` and `@frontmcp/observability`, and for the calls `CallRecorderPlugin` records. In a log entry and with `redactFields()`, an `Error` with such a member keeps its name and message as members, and a class instance with members below the depth limit of five levels is `[TRUNCATED]`, as a plain object is. Unchanged: plain objects and lists, a class instance with nothing to redact, and `Date`, `Map`, `Set`, `RegExp` and `Error` values without such a member. To change: nothing for most servers. A callback sink or a caller of `redactFields()` that needs the class of a nested value (`entry.attributes.account instanceof Account`) reads its members instead.

**Before:**

```typescript
observability: { logging: { redactFields: ['password'], sinks: [{ type: 'stdout' }] } }
// 1.x
this.logger.info('order', order); // the own members of `order`, whatever its toJSON() returns
redactFields({ account: new Account('ada') }, ['password']).account; // the same instance, as it is
```

**After:**

```typescript
// 2.0
this.logger.info('order', order); // what order.toJSON() returns
redactFields({ account: new Account('ada') }, ['password']).account; // { owner: 'ada', password: '[REDACTED]' }
```

**Automatic fix:** no

## BC2-311: The span of a request a tool sends names no query values

**Package:** `@frontmcp/observability` | **Category:** change | **Severity:** low

In 1.x the client span of a `this.fetch()` holds the URL of the request as it was given. In 2.0 its `url.full` names the scheme, host, path and query names, with `REDACTED` in place of each query value and of a user name and password, as the OpenTelemetry conventions describe, and it has no fragment. When the request fails, the fetch span and the spans of the call leave those values out of their status and `exception` event too. Unchanged: the request itself, a URL without a query, and every other attribute. To change: nothing in code. A dashboard or a sampling rule that reads a query value from `url.full` reads the path or a query name, or an attribute you set yourself with `this.telemetry.setAttributes()`.

**Before:**

```typescript
// 1.x: the attributes of the client span of this.fetch('https://api.example.com/items?cursor=c2&limit=50')
'url.full': 'https://api.example.com/items?cursor=c2&limit=50'
```

**After:**

```typescript
// 2.0
'url.full': 'https://api.example.com/items?cursor=REDACTED&limit=REDACTED'
```

**Automatic fix:** no

## BC2-312: The OTLP log sink does not follow redirects

**Package:** `@frontmcp/observability` | **Category:** change | **Severity:** low

In 1.x the `otlp` log sink follows a redirect of the collector's endpoint. In 2.0 it sends its headers and log lines to the configured `endpoint` alone: a 3xx answer is a failed export, reported on the console with the endpoint to change, and the sink keeps the lines for its next export, up to `maxQueueSize` entries and 8 million characters. Unchanged: every other answer, and the export of traces. To change: set `endpoint` (or `OTEL_EXPORTER_OTLP_ENDPOINT`) to the final URL of the collector, such as the `https://` one.

**Before:**

```typescript
// 1.x: http://collector.example.com answers 308 to https://, and the logs arrive there
observability: {
  logging: {
    sinks: [{ type: 'otlp', endpoint: 'http://collector.example.com' }];
  }
}
```

**After:**

```typescript
// 2.0: name the endpoint that takes the logs
observability: {
  logging: {
    sinks: [{ type: 'otlp', endpoint: 'https://collector.example.com' }];
  }
}
```

**Automatic fix:** no

## BC2-313: Only its own user reads a server's log and process files

**Package:** `@frontmcp/sdk`, `frontmcp` | **Category:** change | **Severity:** low

In 1.x `~/.frontmcp/logs` and `~/.frontmcp/pids` (or those under `FRONTMCP_HOME`) and the log of the dev bridge (`.frontmcp/dev.log`) get the default access of the user's umask. In 2.0 only the user the server runs as can read them: the folders have mode 0700 and the bridge log 0600, also those 1.x created, once a server, `frontmcp start` or the `daemon start` of a built CLI uses them. Unchanged: `~/.frontmcp` itself, the folder `FRONTMCP_LOG_DIR` (or `--log-dir`) names, a `logs` or `pids` folder that is a symbolic link or belongs to another user, and Windows. To change: nothing when the same user reads the logs. A log collector that runs as another user reads a folder of `FRONTMCP_LOG_DIR`, which keeps the access you give it, or `~/.frontmcp/logs` as a symbolic link to such a folder.

**Before:**

```bash
# 1.x: the folders have the default access of the user's umask
ls -ld ~/.frontmcp/logs ~/.frontmcp/pids # drwxr-xr-x
```

**After:**

```bash
# 2.0
ls -ld ~/.frontmcp/logs ~/.frontmcp/pids # drwx------
# a log collector that runs as another user reads a folder you name
FRONTMCP_LOG_DIR=/var/log/my-server my-server --stdio
```

**Automatic fix:** no

## BC2-314: The HTTP skill documents give the tools of the caller's `tools/list`

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `/llm_full.txt` and `GET /skills/{id}` give the schemas of each tool a skill names that is on, the same for every caller. In 2.0 they judge the tools as `skills/load` does: one that the caller's `tools/list` leaves out, by its `authorities` or by `publicAccess`, is among the missing tools, without its schema. With `skillsConfig.auth` `'api-key'`, `'bearer'` or `'public'`, which surface no claims, that is every tool with `authorities`. `GET /skills/{id}` also answers 404 for a stored skill with `authorities` on a server without an `authorities` config, as `skills/load` refuses it. Unchanged: tools without `authorities`, and `/llm.txt` and `GET /skills`, which give names only. To change: for a client that plans with such tools use `skillsConfig.auth: 'inherit'`, and call with a token that satisfies them. In a custom route pass `authInfo` in the last argument of `formatSkillsForLlmFull()`: without it the caller is anonymous. Set `authorities` on `@FrontMcp` when a stored skill declares them.

**Before:**

```typescript
// 1.x: one answer for every caller
const skill = await (await fetch(`${url}/skills/reports`)).json();
// { availableTools: ['list_reports', 'export_report'], missingTools: [], isComplete: true, … }
```

**After:**

```typescript
// 2.0: for a caller whose tools/list has no `export_report`
const skill = await (await fetch(`${url}/skills/reports`)).json();
// { availableTools: ['list_reports'], missingTools: ['export_report'], isComplete: false, … }
```

**Automatic fix:** no

## BC2-315: The HTTP skill documents are not cached by clients or proxies

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `/llm.txt`, `/llm_full.txt`, `/skills` and `/skills/{id}` answer without a `Cache-Control` header. In 2.0 they answer `Cache-Control: no-store` and `Pragma: no-cache`, since the skills and tools they give depend on the caller. Unchanged: `skillsConfig.cache`, which keeps the documents on the server. To change: nothing for a client that reads them. A CDN in front of a server with `skillsConfig.auth: 'public'` that keeps these paths needs a rule that sets its own time.

**Before:**

```typescript
// 1.x
(await fetch(`${url}/llm.txt`)).headers.get('cache-control'); // null
```

**After:**

```typescript
// 2.0
(await fetch(`${url}/llm.txt`)).headers.get('cache-control'); // 'no-store'
```

**Automatic fix:** no

## BC2-316: `ui.contentSecurity` keeps three `position` values in a `style` attribute

**Package:** `@frontmcp/uipack` | **Category:** change | **Severity:** low

In 1.x a widget with `ui.contentSecurity` loses `position: fixed`, `position: sticky` and a `position` set with `var()` from its `style` attributes. In 2.0 `static`, `relative` and `absolute` are the values that stay: `inherit`, `initial`, `unset`, `revert` and `attr()` are removed too, and so is a `position` with a comment before its colon. `sanitizeHtml()` of `@frontmcp/uipack` does the same. Unchanged: the other declarations of the attribute, `<style>` elements, and widgets without `ui.contentSecurity`. To change: write one of the three values in the attribute, or position the element with a rule in a `<style>` element.

**Before:**

```typescript
// 1.x, with ui.contentSecurity
// <div style="position: inherit; top: 0"> is kept as it is
```

**After:**

```typescript
// 2.0, with ui.contentSecurity
// <div style="position: inherit; top: 0"> becomes <div style=" top: 0">
```

**Automatic fix:** no

## BC2-317: The bundle of a prebuilt manifest is a JavaScript file with a plain name

**Package:** `frontmcp` | **Category:** change | **Severity:** low

In 1.x the bundle of a hand-written manifest can be any type of file. In 2.0 the bundle is a `.js`, `.mjs` or `.cjs` file, and each part of its path starts with a letter, a digit or `_` and has only those, `.` and `-`. Neither an app nor its bundle can be named `yarn.lock`, `.npm-extension.cjs`, `.npm-extension.mjs` or `binding.gyp`. Any other manifest is refused before anything is installed, with an error that names the rule. So is a package that does not have the bundle its manifest names; 1.x reported it as installed. npm installs the runtime packages before the package's files are copied, so an update that npm can't finish leaves the installed bundle as it was. The install also stops when `~/.frontmcp/apps/<name>` has an `npm-shrinkwrap.json`, a `yarn.lock` or an `.npm-extension` file, which no install writes. Unchanged: the packages `frontmcp build` makes, in 1.x and 2.0, whose bundle is `<name>.bundle.js`, unless the app has one of those names, and the apps already installed. To change: build the package with `frontmcp build --target node`, or rename the bundle and the `bundle` of a manifest you write by hand. Remove a file the install names from the app's folder, and install again.

**Before:**

```jsonc
// 1.x: my-app.manifest.json, written by hand, names any type of file
{ "name": "my-app", "bundle": "dist/my app", … }
```

**After:**

```jsonc
// 2.0: a .js, .mjs or .cjs file, as `frontmcp build --target node` names it
{ "name": "my-app", "bundle": "my-app.bundle.js", … }
```

**Automatic fix:** no

## BC2-318: The active skills of a session are kept in its session store

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

A skill that a client activates with `skills/load` (`activateSession: true`) is active for as long as the session lasts. In 2.0 a server with a session store (`redis`, `sqlite`, `transport.persistence`) keeps the active skills in the record of the session, so that every instance holds the session's `tools/call` to them, also after a restart. In 1.x the instance that answered `skills/load` keeps them in its memory. A task that runs in a worker process (`tasks.runner: 'cli'`) runs under the skills that were active when it was created; what the session activates later applies to its next calls. When the server cannot tell which skills are active, it runs no tool. While the session store cannot be read or written, `tools/call` on a server with skills, and `skills/load` with `activateSession: true`, fail with `SKILL_SESSION_UNKNOWN` (503, retryable), and the session goes on once the store answers. That holds for a session opened in process too when the host names its id (`session: { id }`). A session whose record is gone, or does not tell its active skills, ends: the requests that follow get `404`, and the client initializes a new session, in which no skill is active. A server with skills ends a session that 1.x stored in that way, and a server without skills one that has an active skill. While instances of 1.x and 2.0 share a store, a session that both serve ends too, so update all of them. Each `tools/call` of a stored session reads the record when the server has skills, and the `tool_called` event of a skill session counts its `callNumber` from the last change of the skills. Unchanged: a session without a store, one over stdio, and one opened in process under an id the server makes, which keep their active skills in memory, and a request without an MCP session, which activates none (`session.activated` is `false`). To change: a client initializes again when it gets `404`, and then activates its skill again. A class that implements `SessionStore` of `@frontmcp/auth` also needs `update(sessionId, change, ttlMs)`, which replaces a stored session in one step.

**Before:**

```typescript
// 1.x: after a restart or an update, initialize again and activate the skill again
await client.connect(transport);
await client.request('skills/load', { skillIds: ['review-pr'], activateSession: true, policyMode: 'strict' });
```

**After:**

```typescript
// 2.0: do that once after the update. From then on the session keeps its active skills, also after a restart
await client.callTool({ name: 'merge_pr', arguments: {} }); // refused: not a tool of `review-pr`
```

**Automatic fix:** no

## BC2-319: CodeCall and a loaded skill name the tools whose feature flag is on for the caller

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-codecall`, `@frontmcp/plugin-feature-flags` | **Category:** change | **Severity:** low

A tool whose `featureFlag` is off for the caller is left out of `tools/list` and refused by `tools/call`. In 2.0 `codecall.search`, `codecall.describe`, a script's `getTool()` and its namespaces leave it out too, with `review` on a call of it is denied as of a tool that is not available, and `skills/load`, `GET /skills/{id}` and `/llm_full.txt` report it as missing, without its schema, and `skills/search` as not available. A namespace whose tools are all left out is gone, and a script that names it is refused as a whole (`Unknown identifier`). In 1.x they name it, and the call is refused. They ask a new flow, `tools:filter`, which tools are on for the caller: it leaves out the tools whose `enabled` is off, `FeatureFlagPlugin` those whose flag is off, and a plugin of your own can hook it. Each search, description and script evaluates the flags of the tools, in one batch. `skills/search` gives `available: false` for each tool that `skills/load` reports as missing, whatever the reason. Unchanged: the call itself, which answers `FEATURE_FLAG_DISABLED`, and the answers of `codecall.search` and `codecall.describe`, which are kept for a minute per caller. To change: a plugin that hides tools from `tools/list` with its own `tools:list-tools` hook hides them from CodeCall and loaded skills with a `Did('filterTools')` hook on `tools:filter`.

**Before:**

```typescript
// 1.x: reports.forecast has `featureFlag: 'planning'`, which is off
return Object.keys(reports); // ['read', 'forecast']
```

**After:**

```typescript
// 2.0
return Object.keys(reports); // ['read']
```

**Automatic fix:** no

## BC2-320: `channel-reply` answers an error of `onReply()` as any tool does

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

When `onReply()` of a two-way channel throws, `channel-reply` still answers `isError: true`, and the answer is now that of any tool that throws. A `PublicMcpError` answers its own message and code. In production any other error answers `Internal FrontMCP error. Please contact support with error ID: err_…`, and its message is in the server's log under that ID; in development its message goes out as before. The text no longer starts with `Error: Failed to send reply to channel`, and `_meta` has the `code` and the `errorId`. To change: throw a `PublicMcpError` from `onReply()` for a reason Claude should read, such as a closed chat, and look for `isError` instead of the text.

**Before:**

```typescript
// 1.x
async onReply(reply: string) {
  if (!(await post(reply)).ok) throw new Error('The chat is closed');
}
// content: 'Error: Failed to send reply to channel "support": The chat is closed'
```

**After:**

```typescript
// 2.0: a reason for Claude to read is a public error
async onReply(reply: string) {
  if (!(await post(reply)).ok) throw new PublicMcpError('The chat is closed', 'CHAT_CLOSED', 409);
}
// content: 'The chat is closed', _meta.code: 'CHAT_CLOSED'
```

**Automatic fix:** no

## BC2-321: In a browser, a channel handles the event of a request after that request

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x, in a runtime without `node:async_hooks` and without `AsyncContext` (a browser), a channel handles an event that a request raises (an app event a tool emits, the end of a job or of an agent) while that request runs. A call whose tool ends before the `onEvent()` it set off is then answered with an error, and only once `onEvent()` has ended. In 2.0 the channel handles the event after the request, in a turn of its own: the call is answered with what its tool returned, and `onEvent()` and the hooks of the notification still find the caller, the session and the trace of the request. Unchanged: Node.js, Bun, Deno and Cloudflare Workers, where `onEvent()` starts at once. To change: a tool, a job or an agent that runs in a browser must not wait for what the `onEvent()` of an event it raises does, since that starts once the request has ended. Return, and let the channel or a later call tell the client. A call that waits for an answer of its client (an elicitation) gives up its turn for that time, so `onEvent()` can run then, before the call is answered.

**Before:**

```typescript
// 1.x, in a browser: the tool waits for what the channel does with the event
this.scope.channelEventBus.emit('order.paid', { orderId });
await this.get(Receipts).written(orderId); // onEvent() writes it
```

**After:**

```typescript
// 2.0: the channel writes the receipt once this call is answered
this.scope.channelEventBus.emit('order.paid', { orderId });
return { orderId, receipt: 'pending' };
```

**Automatic fix:** no

## BC2-322: A job run belongs to the server that started it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x servers that share one job store (the same `redis.keyPrefix` or `jobs.store.keyPrefix`, or one SQLite file) also share their runs. In 2.0 a run is known only to the server that started it: its record names that server (`serverName`, its `info.name`), and a server of another name leaves it alone, when it boots too. A server of an earlier version on the same store does not read that name and still takes the runs of the others for its own, so update all servers on a shared store together. A run that 1.x stored names no server and is treated as before, by whichever server finds it. Unchanged: one server, whatever the number of its instances, and servers with a store each. As in 1.x, a workflow registered at runtime is known only to the process it was registered in, until that process ends. To change: give every instance of a deployment, and the process of a detached job, the same `info.name`, with no pod name or colour in it. A client asks the server that started a run about it. Let the runs of a server end before it gets another `info.name`; one that is left unfinished then expires 24 hours after its last write.

**Before:**

```typescript
// 1.x: a deployment that names each of its instances, on one job store
@FrontMcp({
  info: { name: `billing-${process.env.HOSTNAME}`, version: '1.0.0' },
  redis: { provider: 'redis', host: 'redis.internal' },
  jobs: { enabled: true },
})
```

**After:**

```typescript
// 2.0: a run is known only to the server that started it, so its instances have one name
@FrontMcp({
  info: { name: 'billing', version: '1.0.0' },
  redis: { provider: 'redis', host: 'redis.internal' },
  jobs: { enabled: true },
})
```

**Automatic fix:** no

## BC2-323: The surface hash of a list is keyed by the server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`_meta['frontmcp/surface']` of `tools/list`, `resources/list`, `resources/templates/list` and `prompts/list` is a hash of the list. A client sends it back with a call, so the server knows which list the call was made from. In 2.0 the server keys it, with a key derived from `MCP_SESSION_SECRET`, and a client reads it from the list it was given. Instances with the same `MCP_SESSION_SECRET` give one list the same hash. A server without that secret uses a key of its own process: a call that sends back the hash another process gave, for a tool that is gone, hidden or off, is answered `STALE_TOOL_LIST`, and one for a listed tool runs. Unchanged: the format (16 hexadecimal characters), and calls that send no hash. To change: nothing for a client that sends back the hash it was given; one that kept a hash from before the update lists the tools again when it is told to. A test that expects a certain hash reads it from the list, or calls `surfaceHash()` of `@frontmcp/sdk` in the server's process. Set `MCP_SESSION_SECRET` on every instance behind a load balancer.

**Before:**

```typescript
// 1.x: a hash of the list
const { _meta } = await client.listTools();
```

**After:**

```typescript
// 2.0: keyed with MCP_SESSION_SECRET. Send back the hash the server gave
const { _meta } = await client.listTools();
await client.callTool({ name, arguments: {}, _meta: { 'frontmcp/surface': _meta['frontmcp/surface'] } });
```

**Automatic fix:** no

## BC2-324: CodeCall names an anonymous caller the tools `publicAccess` lists

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

`publicAccess.tools` lists the tools an anonymous caller may see in `tools/list` and call. In 2.0 `codecall.search`, `codecall.describe`, a script's `getTool()` and its namespaces go by it too: they leave out the other tools, and with `review` on a call of one is denied as of a tool that is not available. A namespace whose tools are all left out is gone, and a script that names it is refused as a whole (`Unknown identifier`). In 1.x they name every tool, and the call of one that is not listed is refused. The flow `tools:filter` applies it, behind the hooks of its `filterTools` stage (BC2-319). Unchanged: a signed-in caller, a server without `publicAccess.tools`, and the call itself, which answers `PUBLIC_ACCESS_DENIED`. To change: list the tools that the scripts of anonymous callers use in `publicAccess.tools`, as their calls need already.

**Before:**

```typescript
// auth: { mode: 'public', publicAccess: { tools: ['reports.read', 'codecall.execute'] } }
// 1.x: a script of an anonymous caller
return Object.keys(reports); // ['read', 'close']
```

**After:**

```typescript
// 2.0
return Object.keys(reports); // ['read']
```

**Automatic fix:** no

## BC2-325: The cache tells callers a host names in process apart by all the host gives

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

A host names a caller in process in the `authContext` of a direct call or of the WebMCP plugin, in the `session` and `authToken` of a connected client, or with `setAuthInfo()` of an in-memory server. In 2.0 the key of such a caller's entries holds what the host gives: the `user.sub` with the `clientId` and token when the two IDs differ, the `clientId` with the token when there is no `user.sub`, the token alone, or the tenant alone, the last two and a user with another `clientId` within the session. A direct caller known by a token alone shares no entries with other processes on the same Redis, or with its own process after a restart. The entries of a connected client's `user.sub` are the user's in every session. Entries of a user whose `iss` ends with a slash are computed once more, over HTTP too. Otherwise unchanged: callers over HTTP, and callers with a `user.sub` in direct calls and pages. To change: give every user a `sub`, as text, and with `setAuthInfo()` the same ID as `clientId`, so that their sessions, processes and tokens share entries.

**Before:**

```typescript
// The application is named, the user is not
setAuthInfo({ token, clientId: 'desk-app' });
```

**After:**

```typescript
// 2.0: entries of the user, in every session and with every token
setAuthInfo({ token, clientId: userId, user: { sub: userId } });
```

**Automatic fix:** no

## BC2-326: Each caller of a WebMCP page has a session of its own

**Package:** `@frontmcp/plugin-webmcp` | **Category:** change | **Severity:** low

The calls of a page's agents run as the caller `authContext` names. In 2.0 each caller has a session of its own: two callers are told apart by issuer (a `user.iss` that is not the server's own), tenant (`extra.tenant`) and subject (`extra.userId`, else `extra.sub`, else `user.sub`), and without a subject by the `token` and the tenant. A caller that `authContext` names again finds its session again. What is kept for a session, such as `session` memory and approvals, credentials with `scope: 'session'` and the values a script keeps, is the caller's own. The session IDs differ from those of 1.x: a caller that `authContext` names has `webmcp:<id>:<hash>`, and one without a `sub` is `anon:webmcp:<hash>` in place of `anon:webmcp`, anonymous as before. What a page kept before it names its user stays with the page's own session, `webmcp:<id>`. Unchanged: a page without `authContext`, and a `sessionId` in it, which is used as it is. One caller per session id: what is kept for a session belongs to whoever uses it. To change: give `authContext` the `user`, with a `sub`, from the start: callers with a `user` without a `sub`, and no `token` or tenant, count as one. For a caller with a `token` alone each new token starts a new session, without what the earlier one kept. Code that reads `this.context.sessionId` on a page does not compare it with a fixed `webmcp:<id>`.

**Before:**

```typescript
// 1.x: this.context.sessionId is 'webmcp:<id>'
WebMcpPlugin.init({ authContext: () => ({ user: { sub: signedIn.id } }) });
```

**After:**

```typescript
// 2.0: this.context.sessionId is 'webmcp:<id>:<hash>', a session for each caller
WebMcpPlugin.init({ authContext: () => ({ user: { sub: signedIn.id } }) });
```

**Automatic fix:** no

## BC2-327: Approvals and Remember know a user by `user.sub` before `clientId`

**Package:** `@frontmcp/plugin-approval`, `@frontmcp/plugin-remember` | **Category:** change | **Severity:** low

`user` approvals and `user` memory belong to the user a request names: `authInfo.extra.userId`, else `extra.sub`, else the `sub` of `authInfo.user`, which 2.0 reads before `authInfo.clientId`. So a host may give the ID of its application as `clientId` with `setAuthInfo({ clientId, user: { sub } })`. A caller given a `user` and no `clientId` has `user` memory and approvals too. A user a host names in process with the `iss` of another issuer than the server's own has approvals of their own for that issuer, and is asked to approve again (BC2-332). Unchanged: callers over HTTP, of `create()`, `connect()` and `server.callTool()`, whose two IDs are the same, and a caller given a `clientId` and no `user`. Where a host gives two different IDs, what an earlier version stored under the `clientId` is not taken over by any user: the user is asked to approve again, and the user's memory starts empty. It stays with a caller given that `clientId` alone. To change: nothing for a host that gives the user's own ID as `clientId`. One that gives an application's erases the memory stored under it with `eraseOwner({ userId: '<client id>', issuer, tenant })` of `RememberEraserToken` (`issuer`: the `iss` of the `user`, `tenant`: `extra.tenant`, each if the host gives one), and lets the `user` approvals stored under it expire or removes them from the store.

**Before:**

```typescript
// 1.x
setAuthInfo({ token, clientId: 'desk-app', user: { sub: 'ada' } });
```

**After:**

```typescript
// 2.0: the approvals and the memory of 'ada'
setAuthInfo({ token, clientId: 'desk-app', user: { sub: 'ada' } });
```

**Automatic fix:** no

## BC2-330: The `arguments` of a `codecall.resume` stay with their call

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

Corrected `arguments` of a `codecall.resume` are for one call of the run. The new input `position` names it: send the `paused.call.position` of the answer with them. Without `position`, arguments the run was sent before are for the call they were first sent for, and new ones for the call it is paused before. A resume for another call than the paused one runs nothing: the answer is `denied` with `paused`, its `reason` names both calls and says how to go on, and the run stays paused. Three cases need `position`: a later call with the same arguments as an earlier one; new arguments in a retry whose `requestState` is missing or cannot be verified (protocol 2026-07-28); and those of a resume that was refused or failed before the run took them, for example while another request was resuming it. Once that happened to two different sets, any new arguments need it. On protocol 2026-07-28 the answer to a question about the call counts for the arguments the call had then: when another `codecall.resume` gave it others since, the request that brings the answer runs nothing, whatever `arguments` it sends, and is `denied` with `paused` too, or gets `RUN_NOT_PAUSED` once the run went on. So is a request without `arguments` when its `requestState` expired, is missing or cannot be verified, and the call has corrected arguments: a new `codecall.resume` asks again. On every protocol a resume that is still checked when another one gives the call other arguments gets that answer too. What the tool of the call asks the client itself is asked again when the call gets other arguments: the key of a question about corrected ones has their hash in it. Arguments the run's record has no room to note in `runs.maxRecordBytes` are refused with `RUN_CORRECTION_TOO_LARGE`, with `position` as well. The run keeps the arguments sent last until their call ran, whatever its reviewers answer, so a resume without `arguments` sends those to the reviewers again. A run that stops for another call before the corrected one ran is over, since it keeps the arguments of its paused call only, unless the script got the refusal of the corrected call and went on to a later one. The answer of a run that is over has no `paused` and names the call that did not run, those that ran and those that were still in their tools, so the client sends only the rest, in a new script; a call that had not reached its tool by then does not run any more, unless it had used a person's approval. When a run with corrected arguments cannot pause for something its client has to do, it ends too, and the client is asked nothing. A run that ended with a failure (`runtime_error`, `tool_error`, `timeout`, `cancelled`, or an answer of the review or the budgets), with or without corrected arguments, starts no further call but one that used a person's approval (not even that one when the run was cancelled, or ended since another call needs something of the client), and its answer names those that did not run. Otherwise a run that is never sent `arguments` is unchanged. To change: an agent that reads the tool's description needs nothing. Code that calls `codecall.resume` with `arguments` sends `position` too, and reads the `reason` of a `denied` answer that has `paused`.

**Before:**

```typescript
// 1.x
await client.callTool('codecall.resume', { runId, arguments: { id: 'o2', copies: 5 } });
```

**After:**

```typescript
// 2.0: `position` names the call the arguments are for
const { position } = answer.paused.call;
await client.callTool('codecall.resume', { runId, arguments: { id: 'o2', copies: 5 }, position });
```

**Automatic fix:** no

## BC2-331: A person is asked about a call only when it can run with the answer

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

CodeCall asks a person about a call of a script only when that call can run once they approve. This is about a run that cannot pause: with `runs` or `runs.resume` off, with results over `runs.maxRecordBytes`, or of a caller without an owner (a client that is not signed in, on protocol 2026-07-28). When such a script calls read-only tools first, and then a call that needs an approval as it is made, nobody is asked: the answer is `denied`, and its `reason` names the calls that ran, so the agent sends the rest in a script of its own, whose call the person is asked about. In 1.x a client on protocol 2026-07-28 gets the question first, and `needs_approval` after the person approved. When the arguments of a call come from `Date` or `Math.random()`, the person is asked once, and the answer is `denied` and says to write the arguments out in the script; in 1.x they are asked again for each new value. Unchanged: a run that can pause, a call whose arguments the script writes out, which is asked about before the script runs, and an answer that waits for the Approval plugin. To change: an agent that follows the `reason` needs nothing. For scripts that read first and then make an approved call, leave `runs.resume` on and have clients sign in.

**Before:**

```typescript
// 1.x, `runs: { resume: false }`: the person is asked, and the answer is `needs_approval` once they approve
await callTool('orders.get', { id: 'o1' });
return await callTool('orders.close', { id: 'o' + 1 });
```

**After:**

```typescript
// 2.0: that script is `denied`, and `orders.get` ran; the person is asked about the rest, sent on its own
return await callTool('orders.close', { id: 'o' + 1 });
```

**Automatic fix:** no

## BC2-332: Credentials and approvals know a user a host names in process by issuer

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-approval`, `@frontmcp/plugin-cache`, `@frontmcp/plugin-feature-flags` | **Category:** change | **Severity:** low

A host names a user in process in the `authContext` of a direct call or of the WebMCP plugin, in the `session` of a connected client, or with `setAuthInfo()` of an in-memory server. In 2.0 that names one user to everything kept per user: approvals, memory, `this.authProviders`, `this.credentials`, `this.secureStore`, job runs, tasks, cached answers and those of `idempotent` tools. The subject is `extra.userId`, else `extra.sub`, else `user.sub`; the `clientId` counts only without one, and then has no credentials. An ID or a tenant may be a number, which is its text: `7` is the user `'7'`. A host that gives numbers has its users approve tools and connect accounts again. An empty one is none. The tenant (`extra.tenant`) goes with it, and so does a `user.iss` that is not the server's own, as the issuer of such a token does over HTTP, also in limits per user. Users named with such an `iss` connect their accounts and approve their tools again. What they stored before stays with the user of the same `sub` without an issuer. With `setAuthInfo()` a `user` is enough for credentials, without `extra.user`. With a `user` and another `extra.user`, `this.credentials` and `this.secureStore` follow the `user`; name the person as `extra.userId`. A direct call or a WebMCP page given an `extra.user` and no `user` runs as that user, for authority rules too, in place of `direct` or an anonymous caller. Feature flags go by the same subject, without the issuer: with `setAuthInfo({ clientId: 'desk-app', user: { sub: 'ada' } })` the flags are those of `ada`, in place of those of `desk-app`. A `user` without a `sub` in a direct call or a connected client is `direct:<hash>`, one for each `token`, in place of `direct`: what is kept for such a user starts empty, and again with each new token, so give the `sub`. With `claimsMapping.tenantId`, a claim that is a number is `user.tenantId` as text in authority rules and event audiences, over HTTP too. Otherwise unchanged: callers over HTTP, users named without an `iss` or with the one of the server or of its provider, and otherwise the subject that authority rules read. To change: a host whose flag rules name the ID of its application gives the plugin a `userIdResolver` that returns `ctx.authInfo?.clientId`. A host that names every user with another issuer erases what they stored before once, with `deleteUser({ sub })` of `AUTH_PROVIDERS_VAULT`; `deleteUser({ sub, principalIssuer })` erases what is kept for the user of that issuer. The `deleteUser()` of an `authProvidersVault.source` is asked for the issuer without and with a slash at its end, so one that rejects for a user it does not know returns instead: its error fails the call. For a host that gives an `extra.userId` and another `extra.sub` or `user.sub`, cached answers, credentials, secrets, job runs and feature flags follow the `extra.userId`, so they start empty for that user. In a release candidate of 2.0 the stored answer of an `idempotent` tool was kept by the `extra.userId`, else the `extra.sub`, else the `clientId`, else the session. A caller named by one of the first two finds it again. It is not found for another caller of an in-memory server whose `clientId` is missing or is not the `user.sub`, nor for a user whose token has no `iss`, nor for a caller a host names in process only by a `token`, a tenant, `extra.user` or a number, so the call runs again when it is sent again: let the stored answers expire (their `ttl`), and do not run two versions on one store.

**Before:**

```typescript
// 1.x: credentials kept under the `sub`
server.callTool('sync', {}, { authContext: { user: { sub: 'ada', iss: 'https://127.0.0.1:9443' } } });
```

**After:**

```typescript
// 2.0: kept under the issuer and the `sub`, so ada connects her account again
server.callTool('sync', {}, { authContext: { user: { sub: 'ada', iss: 'https://127.0.0.1:9443' } } });
```

**Automatic fix:** no

## BC2-333: Every budget of CodeCall needs a storage that can count

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

CodeCall counts what each caller uses of a budget in `budgets.storage`, which needs an atomic increment. Memory, Redis, Upstash, SQLite, Cloudflare D1 and Durable Objects have one; Cloudflare KV does not. In 1.x `budgets` with `recordsChanged` limits alone can be set up with Cloudflare KV. In 2.0 every kind of budget needs a storage that counts: with `budgets.storage: { type: 'cloudflare-kv' }` no call of a script or of `codecall.invoke` runs, the answer is `denied` (rule `budget-unavailable`), and the server warns when it starts. Unchanged: budgets on the other storages. To change: give `budgets` another storage; on Cloudflare a D1 database or a Durable Object. Verify: the server starts without the warning `budgets.storage is Cloudflare KV`.

**Before:**

```typescript
// 1.x
CodeCallPlugin.init({
  budgets: {
    limits: [{ name: 'records-per-hour', counts: 'recordsChanged', limit: 200, windowSeconds: 3600 }],
    storage: { type: 'cloudflare-kv', cloudflareKv: { namespace: env.BUDGETS } },
  },
});
```

**After:**

```typescript
// 2.0: a storage that counts, here the D1 database of the Worker's binding
CodeCallPlugin.init({
  budgets: {
    limits: [{ name: 'records-per-hour', counts: 'recordsChanged', limit: 200, windowSeconds: 3600 }],
    storage: { type: 'cloudflare-d1' },
  },
});
```

**Automatic fix:** no

## BC2-335: A hook runs once per call in each app and server its class is installed in

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The hooks that a plugin, a provider or an entry class declares or inherits run once for a call, in each app and each server the class is installed in. The hooks of a base class run first, at equal `priority`: a check that has to run before one of them needs a lower `priority`. A subclass that declares an inherited hook again has one hook, in the base class's place among the hooks of its `priority`. It has both hooks where it gives the hook another `filter` or `appliesTo`, or leaves out a `priority`, `before` or `after` of the base class: it cannot narrow a check of its base class. A hook of an entry class that can never run, inherited or not, stops the server at startup (`InvalidHookFlowError`), one on a prompt class for a flow of another entry type included. So does a hook on a method that a plain value overrides, and one on a setter; where only a call shows it, the call fails with the same error. With standard decorators, a hook on a setter is refused where the class is defined (`InvalidDecoratorMetadataError`). So do `before` and `after` options that form a cycle (`HookOrderCycleError`). The build refuses a lazy app whose plugin declares or inherits a hook that runs for every app, such as one on `http:request` (`LazyAppConfigurationError`). Each message names the hook. A hook decorator on a `#private` method logs a warning, as a flow cannot call that method. To change: where a hook counts, records or bills, check how often such a hook runs; fix or move the hook a message names, or make the lazy app eager; and declare a hook on a method without `#`.

**Before:**

```typescript
@Plugin({ name: 'usage' })
class UsagePlugin {
  @ToolHook.Did('execute') #count() {} // 2.0 logs a warning: a flow cannot call it
}
```

**After:**

```typescript
@Plugin({ name: 'usage' })
class UsagePlugin {
  @ToolHook.Did('execute') count() {} // once for each call
}
```

**Automatic fix:** no

## BC2-336: The status of a task goes to the client that started it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`notifications/tasks/status` goes to the connection a task was started on, over HTTP and in process, also when another connection of the same caller cancels the task. Once that connection is closed or serves another caller, nobody gets it. An HTTP session that the server released while it was idle (`transport.sessions.idleTimeoutMs`, 30 minutes by default) and that its client opens again has a new connection, so it gets no status of tasks started before. `tasks/get` and `tasks/result` answer as before, in every session of the caller. When a task that another process started is cancelled in this one, the connection that cancels it gets the status. A cancelled task tells its client `cancelled` once, not twice. What a widget's `ui/callServerTool` call sends with `this.notify()` goes to the client of that widget, as for `tools/call`. `NotificationService.listRoots()`, `supportsRoots()` and `getCachedRoots()` take the `authInfo` of the request that asks, and then answer for the client of that request, and with no roots once it left; without it, for the client that has the session. Unchanged: `this.listRoots()`, a task started by a direct call, and MCP 2026-07-28, which sends no such notification. To change: a client that waits for a task reads `tasks/get` too, as the specification says, since the notification is optional. A tool that calls `listRoots()` of the service passes `this.authInfo`.

**Before:**

```typescript
// 1.x: asks the client that has the session
const roots = await this.scope.notifications.listRoots(sessionId);
```

**After:**

```typescript
// 2.0: asks the client this call came from
const roots = await this.scope.notifications.listRoots(sessionId, { authInfo: this.authInfo });
```

**Automatic fix:** no

## BC2-337: A user whose token has no issuer has memory and subscriptions of their own

**Package:** `@frontmcp/plugin-remember`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

A token without an `iss`, which `verifyIssuer: false` accepts, names a user of an issuer without a name (BC2-240). In 2.0 `RememberPlugin` and webhook subscriptions of events keep what is theirs under that name too, `''` as the issuer, as credentials, approvals and job runs do. Who starts with empty memory after an update from 1.x or from a release candidate of 2.0: users whose tokens have no `iss`, with or without a tenant, and nobody else. It is all of their `user` memory, and the `session` and `tool` memory of requests without a verified session (stateless HTTP and MCP 2026-07-28); memory of a verified session stays. The earlier values are not read and not moved: they stay under the user ID alone, until their TTL ends if they have one. `eraseOwner({ userId })` of `RememberEraserToken`, without an `issuer` and with the `tenant` if the token names one, erases them, with what is kept for a user of that ID whom a host names in process without an `iss`; on a server without such users, run it once for each user. `eraseOwner({ userId, issuer: '' })` and `{ authInfo }` erase the new ones. A webhook subscription that such a user made before the update ends the first time it would be served: it gets no more events, its callback gets the `terminated` notice (`Access revoked`), and the user subscribes again. In 2.0 the `subscriber.principalIssuer` of the new one is `''`, as before. A subscription that 1.x stored for a user a host names in process without an `iss` looks the same on such a server, so it ends too. Unchanged otherwise: users whose token has an `iss`, users a host names in process, with or without an `iss`, and anonymous callers. To change: tell these users what starts empty, and have clients subscribe again when they get the notice.

**Before:**

```typescript
// 1.x: kept under the user ID alone, for a token without an `iss`
await this.remember.set('theme', 'dark', { scope: 'user' });
```

**After:**

```typescript
// 2.0: kept under the user ID and the issuer '', so the memory starts empty
await this.remember.set('theme', 'dark', { scope: 'user' });
// Erases what 1.x kept
await this.get(RememberEraserToken).eraseOwner({ userId: '1042' });
```

**Automatic fix:** no

## BC2-338: A hook on a class that runs none stops the server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Flow hooks run on a plugin, a provider, an entry class (`@Tool`, `@Resource`, `@Prompt`, `@Agent`, `@Job`) and a flow. Those of an ESM package's providers run for the calls of its app, and those of an `@Agent`'s own `providers` for the calls of its tools. One on a class of another kind (`@App`, `@FrontMcp`, `@Skill`, `@Adapter`, `@Channel`, `@Workflow`, `@Event`, `@HttpRoute`, `@LogTransport`, `@AuthProvider`), declared or inherited, stops the server at startup with `InvalidHookFlowError`, which names the class and the hook. The hooks of a provider are those of the class it names: the one in `useClass`, else the one in `provide`. Its value, factory or static `with()` has to give an instance with those hooks, one of a subclass say. Where one instance serves every request (`useValue`, or `scope: ProviderScope.GLOBAL`), another one, or `undefined`, stops the server at startup with `InvalidHookFlowError`, and `frontmcp build` with it. A build does not run the factory of a `storeProvider()`, so only the server finds that one. With `scope: ProviderScope.CONTEXT` the instance comes with the request, and a call that builds it fails instead: with `ProviderConstructionError` (`PROVIDER_CONSTRUCTION_FAILED`), which names the class, the hook and the provider, where the factory or `with()` gives an instance of a class whose hooks are not those of the class the provider names, such as one under a symbol; and with an error that names the provider or its hook where it gives nothing to run them on. To change: move the hook to a provider or a plugin of the app. Register such a factory for the class it builds, `{ provide: TheClass, useFactory }`, or `{ provide: TheClass, useFactory: () => Other.with() }` for the `with()` of another class, and let it give an instance of the class each time. A `CONTEXT` factory under a symbol that builds a class with hooks does not stop the server at startup: listed on the server (`@FrontMcp({ providers })`), it makes `tools/list` and every call fail, listed on an app the calls of that app. Those hooks never run, and nothing says so where no call builds it, as for one that a plugin lists without exporting or using it. To replace a class with hooks by one without, use `{ provide: TheClass, useClass: ClassWithoutHooks }`, on a container (`@FrontMcp({ container })`) too.

**Before:**

```typescript
@App({ id: 'crm', name: 'CRM', tools: [LookupTool] })
class CrmApp {
  @ToolHook.Did('execute') count() {} // 2.0 refuses to start: an @App class runs no hooks
}
```

**After:**

```typescript
@Provider({ name: 'usage' })
class Usage {
  @ToolHook.Did('execute') count() {}
}

@App({ id: 'crm', name: 'CRM', tools: [LookupTool], providers: [Usage] })
class CrmApp {}
```

**Automatic fix:** no

## BC2-339: An issuer is one, with a slash at its end or without

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-remember` | **Category:** change | **Severity:** low

Some providers write their `iss` with a slash at its end, and some change it. In 2.0 a job run and the stored answer of an `idempotent` tool belong to the user of an issuer however it is written, as credentials do. Job runs stored by an earlier version are found by their owner either way. `eraseOwner({ userId, issuer })` of `RememberEraserToken` erases the memory kept under both spellings. `user` memory itself stays under the `iss` exactly as the token writes it, so no user loses any with the update: a provider that starts to write its `iss` in the other way has users with empty memory. A host that names users in process gives the `iss` exactly as their tokens have it, to have the same memory. In a release candidate of 2.0 the stored answers of users whose `iss` ends with a slash were kept under it: a call that is repeated with the same key after the update runs once more. To change: nothing, but let the retries of `idempotent` calls end before an update from a release candidate, where the `iss` ends with a slash.

**Before:**

```typescript
// 1.x: a run stored for 'https://idp.example.com/' is not one of 'https://idp.example.com'
await client.callTool('get_job_status', { runId });
```

**After:**

```typescript
// 2.0: a run of the same user
await client.callTool('get_job_status', { runId });
```

**Automatic fix:** no

## BC2-340: A baseUrl no request can use stops the server, and an answer without a body is null

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

2.0 builds OpenAPI tools and their requests with mcp-from-openapi 2.13.1, which reads some documents another way than the 2.11 of 1.15.9:

- **`baseUrl`:** the server stops at startup when `baseUrl` of the adapter has a fragment (`#`), or is not an `http(s)` URL with a host: 1.x started, and no call reached its path. A space around it is left out. A query stays, so a proxy (`https://proxy.example.com/?url=https://api.example.com`) works as before. With `baseUrl: ''` the requests go to the servers of the document, and a call fails when the URL of its server has a query or a fragment, where 1.x added the path to its end: give such a URL as `baseUrl`. `compileSkilledBundleFromOpenApi()` throws without a `baseUrl` when the first server of the document has a query or a fragment in its URL, or no host, and a bundle whose service has a `baseUrl` with a fragment is refused.
- **An answer without a body** (204, 205, and any answer to HEAD) has `data: null`, as the output schema of the tool says, where 1.x gave an empty text; an output transform (`dataTransforms`) gets `null` too.
- **A document that takes far more work to read than its size tells** stops the server at startup: when its operations share parts with more than 500,000 values, counted again for each operation and without schemas (a path item, a body, a response, the servers), when a YAML document is nested more than 500 levels deep, when `$ref`s to lists, maps and texts repeat more than 500,000 entries (ten characters of a text count as one), when `$ref`s point through more than 1,000,000 others, and when, in a document with a `$ref` to another one, `$ref`s with other keys beside them copy more than 1,000,000 values of what they name: put the whole API in one document.
- **Tools that are very large together** stop the server at startup: when all generated tools hold more than 10,000,000 schema nodes (more for a document of over 1.7 million characters). Choose the operations with `includeTags` or `includePaths` of `generateOptions`, or raise `maxTotalSchemaNodes` there. `compileSkilledBundleFromOpenApi()` throws above the same limit, counted for the operations that its skills name, and has no option for it: split the bundle.
- **An option of `loadOptions` of another type than its own** (`allowedHosts: 'example.com'` is no list) stops the server at startup.
- **A `$ref` that is not resolved:** where a line at startup names one, what that `$ref` describes is not checked, only by the API. With `loadOptions: { dereference: false }` the server starts too, but a body described by a `$ref` is one `body` input that is not checked, and a value injected for a field of that body is not sent.
- **A name that the body lists in `required`** and does not describe in `properties` is an input now, a required one where the body is required. When a parameter has the same name, the two inputs are `queryId` and `bodyId` for `id`, and an `inputTransforms` entry for `id` fills both.
- **An operation whose security requirement names scopes that are no list** (`{ login: { read: true } }`) makes no tool; a warning at startup names operations that make no tool, and the console has the reason.
- **An API key in a header that the HTTP client or a proxy sets** (`Host`, `X-Forwarded-User`): an operation that needs it makes no tool, unless its `security` has another alternative, which is used then. A line on the console names the operation. Take the key out of the document with an overlay (`loadOptions.overlays`): only its scheme (`{ target: "$.paths['/orders'].get.security[0].proxyUser", remove: true }`), since the operation can need another credential too, and also from the requirement of the whole document (`$.security[0].proxyUser`) where that names it. Then set the header: a value that is the same for every caller goes into `additionalHeaders`, and one that differs by caller is set with `headersMapper`. Both are set on every request of the adapter, so where only some operations may get the value, give these an adapter of their own, with `includePaths` there and `excludePaths` in the other one. In a Skilled OpenAPI bundle, an operation whose auth binding has such a header fails each call: it needs the key in another header.
- **An object as a credential**, such as a `Buffer`: each call that needs it fails. Give a credential as a text.
- **A required security scheme that is not defined:** another warning names the operations that are called without a credential because the document requires a security scheme and defines none: `staticAuth`, `authProviderMapper` and `securityResolver` can't fill such an operation.
- **A path with a query or a fragment:** the query of a path in the document (`/feed?format=json`) comes before the inputs, which followed a second `?`, and a fragment (`/bucket#acl`) is not sent, nor are the tabs and line breaks of a path and a space at its end; `excludePaths: ['/feed']` leaves out `/feed?format=json` and `/feed#top` too; a `%` of the path that starts no escape is sent as `%25`. A parameter that is the whole query (`in: querystring`) is added to the query of such a path when it is a form; a call that gives it as JSON or a text fails.
- **`tags` written as a text** (`tags: public, beta`) count as a list: `includeTags: ['public']` offers a tool for the operation now, and `excludeTags: ['public']` leaves it out.
- **A `title` or `description` beside a `$ref`**, in a document of OpenAPI 3.1 or later, is the text of that input or output, where the tool had the text of what the `$ref` names.
- **A merge key in a YAML document** (`<<: *audit`) adds the fields of the map it names, where 1.x made an input `<<`; a `<<` that is neither a map nor a list of maps stops the server (`Merge sources must be maps or map aliases`), also inside an example: where it is the name of a field, put it in quotes (`'<<'`).
- **A `$ref` that leads to a list, a number or a text** (`enum: { $ref: '#/x-sizes' }`) is that value, so a call the `enum` doesn't allow fails before anything is sent.
- **A `$ref` that points through another one** (`#/components/schemas/Alias/properties/id`, where `Alias` is a `$ref` itself) leads to the schema behind it, so the tool lists its type and checks it.
- **A list in a body of `application/jsonl`, `application/x-ndjson` or `application/json-seq`** is sent as one JSON text for each item, where 1.x sent one JSON text.
- **An object sent in brackets** (`style: deepObject`) can't have the name of a query credential in another case: beside the credential `Key`, a call that gives the parameter `key` fails. So does a call for which an `inputTransforms` entry injects the whole object, and a line at startup names the entry.
- **An operation that isn't valid**, read with `loadOptions: { validate: false }`, makes a tool now also when its `operationId` is a number, a response is `null` or `parameters` is `{}`, and it can take the name the tool of another operation had, also one that is its `operationId`. Of operations that share a name, the first by path and method has it, wherever it stands in the document. What a per-tool option (such as `inputTransforms.perTool`) sets for the name applies to that one only, and a line at startup names the others: give such operations an `operationId` of their own, and use the name the tool gets from it as the key.

To change: correct the `baseUrl` the message names; compare `data` of a 204 with `null`; correct the operations the warnings name in the document, or in an overlay (`loadOptions.overlays`). Verify: each new `[OpenAPI Adapter: ...]` line at startup says what you expect, and `tools/list` has every tool of 1.x.

**Before:**

```typescript
// 1.x
OpenapiAdapter.init({ name: 'shop', spec, baseUrl: 'https://api.example.com/v1#stable' }); // starts, and every call fails or misses its path
await callTool('deleteOrder', { id: '7' }); // the API answers 204: { status: 204, ok: true, data: '' }
```

**After:**

```typescript
// 2.0
OpenapiAdapter.init({ name: 'shop', spec, baseUrl: 'https://api.example.com/v1' }); // with '#stable' the server does not start
await callTool('deleteOrder', { id: '7' }); // { status: 204, ok: true, data: null }
```

**Automatic fix:** no

## BC2-342: A WebMCP call rejects with the text an MCP client gets, and a Redis cache waits 2 seconds

**Package:** `@frontmcp/plugin-webmcp`, `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

The error an agent of the page gets for a failed call has the text an MCP client gets in production for the same failure: a `PublicMcpError` keeps its text, an `isError` result rejects with its text, and any other error is a neutral message with an error ID, whose cause is in the server's log under that ID. The same goes for `registerWebMcpTools()` when the page's server could not be loaded: a public error keeps its text, and for any other the page's console has the reason. To change: throw a `PublicMcpError` for each text an agent should read, also in `authContext`, in a hook and in the `loadServer` function. `CachePlugin` with `type: 'redis'` or a Redis `global-store` waits 2 seconds for each command, where 1.x had no limit of its own: a lookup without an answer in that time is a miss, and the tool runs. To change: set `commandTimeout` (milliseconds) in the `config` of `type: 'redis'`, or beside `type: 'global-store'`, where Redis takes longer; a client you pass keeps its own limit. With every store type, a cached tool also runs while its store is down, where 1.x failed the call, and identical calls then each run it. To change: for a tool that sends or charges something use an idempotency key (`idempotent: true` on the tool, `_meta['frontmcp/idempotency-key']` in the call), since the cache is no guard against a repeated effect.

**Before:**

```typescript
WebMcpPlugin.init({
  authContext: () => {
    if (!signedIn) throw new Error('Sign in to order');
    return { user: { sub: signedIn.id } };
  },
});
```

**After:**

```typescript
WebMcpPlugin.init({
  authContext: () => {
    if (!signedIn) throw new PublicMcpError('Sign in to order');
    return { user: { sub: signedIn.id } };
  },
});
```

**Automatic fix:** no

## BC2-343: An ID-JAG is redeemed once, and lives ten minutes at most

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

For a server that a release candidate of 2.0 runs with an `id-jag` entry in `auth.assertionGrants`; 1.x has no such grant. The token endpoint redeems each ID-JAG once, by its `iss` and `jti`, and answers `invalid_grant` to another use: a client asks its identity provider for a new ID-JAG for each access token, and after any `invalid_grant`. The use is recorded in the token storage, so several instances need one with a conditional write that they share (Redis, SQLite). A storage without one, and memory in a `distributed` or `serverless` deployment, stop the start; `auth.assertionGrants.allowPerInstanceReplay: true` accepts a record in each instance. A record in memory lasts as long as the process: with Redis or SQLite an ID-JAG that was used stays used after a restart. An ID-JAG lives at most 600 seconds from its `iat`, which may not be in the future: for a provider that issues longer ones, set `maxAssertionLifetimeSeconds` on its entry, up to 3600.

**Before:**

```typescript
// A client of a 2.0 release candidate that keeps an ID-JAG for its next token
const first = await redeemIdJag({ tokenEndpoint, clientId, clientSecret, assertion });
const next = await redeemIdJag({ tokenEndpoint, clientId, clientSecret, assertion });
```

**After:**

```typescript
// 2.0: a new ID-JAG for each token
const first = await redeemIdJag({ tokenEndpoint, clientId, clientSecret, assertion });
const { access_token: another } = await requestIdJag(atTheProvider);
const next = await redeemIdJag({ tokenEndpoint, clientId, clientSecret, assertion: another });
```

**Automatic fix:** no

## BC2-344: The client of an ID-JAG authenticates, and the tenant an ID-JAG names counts

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

For a server that a release candidate of 2.0 runs with an `id-jag` entry in `auth.assertionGrants`; 1.x has no such grant. A client that redeems an ID-JAG authenticates with its secret or a signed client assertion, or proves with DPoP the key the ID-JAG is bound to; any other gets `401 invalid_client`. Register a public client with a secret or a key, or set `allowPublicClients: true` on the entry. A `resource` parameter of the token request names this server, else the answer is `400 invalid_target`. An `aud_tenant` in an ID-JAG is one the entry knows: its `tenant`, or a key of its `audTenants`, else the answer is `400 invalid_grant`. Set at most one of `tenant`, `audTenants` and `tenants` on an entry. Tokens carry the tenant in the claim that a string `auth.tenant` names, or in `auth.assertionGrants.tenantClaim` when it is a function, so with one of the three the server does not start when that claim has another meaning: one tokens use for another value, such as `email`, or one that scopes, roles, permissions or the user are read from, such as `permissions` or what `authorities.claimsMapping` names for them. The same check stops a server with a `wag` entry that has a tenant, or with `assertionGrants.registry` and an `auth.tenant`. A token request whose `scope` names none of the scopes that the ID-JAG names and `allowedScopes` has is answered `400 invalid_scope`: ask for one of them, or leave `scope` out. An ID-JAG that names no scope still gives a token without any. Two entries may name the same tenant when both have the same `organization`.

**Before:**

```typescript
// 2.0 release candidate
issuers: [{ profile: 'id-jag', issuer: 'https://acme.idp.example', jwksUri: 'https://acme.idp.example/keys' }],
```

**After:**

```typescript
// 2.0
issuers: [
  {
    profile: 'id-jag',
    issuer: 'https://acme.idp.example',
    jwksUri: 'https://acme.idp.example/keys',
    tenant: 'acme', // also the only `aud_tenant` its ID-JAGs may name
    allowPublicClients: true, // only for a client that cannot authenticate
  },
],
```

**Automatic fix:** no

## BC2-345: The token of an ID-JAG ends when its entry is changed or removed

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

For a server that a release candidate of 2.0 runs with an `id-jag` entry in `auth.assertionGrants`; 1.x has no such grant. The access token of an ID-JAG names the entry it was issued under, and is served while that entry is configured as it was. When the entry is removed or changed, also by one more pinned key, its tokens end at once with a 401 and the client brings a new ID-JAG. Only the `id`, `accessTokenTtlSeconds` and `maxAssertionLifetimeSeconds` of an entry are free to change. The name of the entry is made with `JWT_SECRET`, so another secret ends them too. Tokens that a release candidate issued name no entry, so they end once with the update. Stop every instance of the release candidate before you start 2.0.0, rather than update them one after another. A server that goes back serves the tokens issued since until they expire, `accessTokenTtlSeconds` after they were issued (an hour at most): a release candidate serves those of every entry, and 2.0 those of an entry you put back exactly as it was. To end them, change `JWT_SECRET` before you go back, which ends every other token of the server too. While instances with the old and the new entries run side by side in a rolling deployment, they refuse each other's tokens until all run the same entries. Webhook subscriptions of a person end when their provider has no entry any more; those that a release candidate stored name none and end once. It kept only the claims that an `authorities.claimsResolver` answers, so where that leaves `gty` out nothing tells them from the subscription of a sign-in: they stay until they expire, or until the person or you delete them. With `incrementalAuth` on, its people reach the entry's `apps`, and an app with `auth: { mode: 'public' }` unless `incrementalAuth.skippedAppBehavior` is `'require-auth'`: a call into another app is refused without a link to authorize it, for a workload grant's token too. To change: list every app they need in `apps`, and let clients ask their provider for a new ID-JAG after a 401.

**Before:**

```typescript
// The configuration a token was issued under
issuers: [{ profile: 'id-jag', issuer: 'https://acme.idp.example', jwks: { keys: [march] } }],
```

**After:**

```typescript
// 2.0: another pinned key is another entry, so the tokens issued before it end
issuers: [{ profile: 'id-jag', issuer: 'https://acme.idp.example', jwks: { keys: [march, april] } }],
```

**Automatic fix:** no

## BC2-346: An injected value fills every parameter and body field of its name

**Package:** `@frontmcp/adapter-openapi` | **Category:** change | **Severity:** medium

An `inputTransforms` entry of the OpenAPI adapter names a parameter or a top-level body field of the operation; in 1.x up to 1.15.9, and in the release candidates of 2.0 up to rc.2, it named one input of a tool. Where a document has the name in more than one place, or in a body that is one `body` input, the value now fills each of them. A line at startup (`inputTransforms: an injected value fills every parameter and top-level body field of its name`) names the tools and the places. What changes for these tools:

- **Schema:** the tool doesn't list the places the value fills, and drops what a call sends there. Two exceptions: a part of a body's schema (`oneOf`, `anyOf`, `allOf`) that names the field stays listed, and what a call sends there is replaced; where only some variants name it, the value is sent only when the call has the name, and a line at startup says so. In a form that has a field of the name itself, a call that gives an object of the form the name too is refused. For a tool with an entry, a body that names no `type` is listed with `type: 'object'`, or `['object', 'null']` when it is optional.
- **Bodies that are sent now:** when a call leaves out an optional body that is one input, a body with the value alone is sent if the document requires no other property in it, also with PATCH and DELETE, and `bodyMapper` runs for it. An optional object that is sent under the names of its properties (in the query, a cookie or a field of a form) is sent the same way. In an optional body whose fields are inputs, a field that shares its name with a parameter is filled only when the call gives another field of the body, or the server has a value for each; a field that has the name alone is filled in any case, as before. GET and HEAD send no body.
- **Objects that take any name:** in a body or query object whose schema doesn't name the field but takes any, what a call sends under the name is dropped, or replaced where the operation has the name in another place. A line at startup names these objects. Nested objects don't change.
- **Lists and objects:** a value that is one is left out of an object whose properties are sent under their own names, unless these are in brackets (`style: deepObject`), and of an optional parameter or form field that shares the name and can't hold it, such as an object in a cookie. What a call sends under the name is dropped there too. A required parameter that can't hold the value, or that the server has none for, is not listed either, so every call fails with an error that names it, also when it has a default (1.15.10 sends the default): give that tool an entry for the one input the value is for, and the required one stays an argument of the call. An object injected for a whole input can't have the name of a parameter or credential sent beside it, and two entries can't send the same name in two objects: the call fails, and the error names `inputTransforms`.
- **Texts:** a call fails when a header can't carry the text injected for it, such as one with a line break, or when a cookie with `style: cookie` can't, such as one with a space, also where the parameter is optional: 1.15.10 leaves it out of the header, and percent-encodes it in the cookie. It fails too for a text that a call can't give in a path either: an empty one, `.`, `..`, one that begins with `;` or contains a slash, and in a `matrix` parameter one with a `;`.
- **Credentials:** a value for the input of a security scheme (`securitySchemesInInput`) goes to that credential alone, and the tool neither lists nor sends an optional parameter or body field of the same name. One the document requires stays an argument of the call, as before, and so does a field of an optional body whose fields are inputs; lines at startup name both kinds. In the adapter's other tools a `global` value fills the input of that very name, as before; other places of the name stay arguments of the call, and a line at startup names them.
- **Objects beside a credential:** where a credential is sent as a query parameter or a cookie, a property of its name in an object whose properties are sent as parameters of the same kind is not filled. The same goes for a name an API can read as the credential's (`api.key` beside `api_key`). A line at startup names the transforms for them. For a cookie that only the resolver of a call names, the call fails, and the error names `inputTransforms`.

To change: read the lines at startup. Where one of the places is not for the value, no entry for the name itself may apply to that tool: use `perTool` or `generator` for it instead of `global`, and name the one input. Otherwise every place of the name gets the value. A body that is one input has no such choice: an entry for the name always fills its property. A `schemaTransforms` or `bodyMapper` that hides or sets the field can stay: `bodyMapper` still runs last.

**Before:**

```typescript
inputTransforms: {
  // addMember has `userId` in the query and in the body, as the inputs `queryUserId` and `bodyUserId`
  global: [
    { inputKey: 'userId', inject: callerId },
    { inputKey: 'queryUserId', inject: callerId },
  ],
}
```

**After:**

```typescript
inputTransforms: {
  generator: (tool) => {
    // an entry for `userId` fills both places of addMember, so that tool gets one for the query alone
    if (tool.name === 'addMember') return [{ inputKey: 'queryUserId', inject: callerId }];
    // no entry for a tool without the input: a line at startup would warn of it
    if (tool.name === 'ping') return [];
    return [{ inputKey: 'userId', inject: callerId }];
  },
}
```

**Automatic fix:** no

## BC2-347: An elicitation ends with the error its client answers

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Over HTTP (Streamable HTTP and SSE) a client may answer an elicitation with a JSON-RPC error, as when it can show no form. In 1.x the tool waits until the time of the question is over, 5 minutes by default, and gets an `ElicitationTimeoutError`. In 2.0 `this.elicit()` of a tool or an agent throws at once: a `McpError` of `@frontmcp/protocol` with the code and the message of the client, as for a client in process. With several instances that relay nothing, that is so on the instance that asked: an error that reaches another one does not count, and the tool waits for the time to be over. When the client ends its session, the question ends too, once the instance that asked learns it, with a `McpError` of the code `-32000` (`Connection closed`). Unchanged: `ElicitationTimeoutError` when the time is over, which the client is told now with `notifications/cancelled`, `ElicitationNotSupportedError` for a client without elicitation, and the status `decline` or `cancel` for what the user chose. To change: code that catches `ElicitationTimeoutError` to go on without an answer catches `McpError` too.

**Before:**

```typescript
// 1.x: also when the client answers with an error, once the time is over
try {
  return await this.elicit('Go on?', schema);
} catch (error) {
  if (error instanceof ElicitationTimeoutError) return { skipped: true };
  throw error;
}
```

**After:**

```typescript
// 2.0: the client's error, at once
import { McpError } from '@frontmcp/protocol';

try {
  return await this.elicit('Go on?', schema);
} catch (error) {
  if (error instanceof ElicitationTimeoutError || error instanceof McpError) return { skipped: true };
  throw error;
}
```

**Automatic fix:** no

## BC2-348: A webhook subscription is suspended once its callback failed for 15 minutes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the twentieth failed attempt in a row suspends a webhook subscription. When many events wait for it, an outage of its callback of a second or two is enough, and the events published after that skip the subscription until its client calls `events/subscribe` again. In 2.0 at least 20 attempts in a row have to fail, and the first of them at least 15 minutes ago. While more than 250 deliveries of the subscription wait for a slot in one process, five failures in a row are enough, once attempts have failed for a minute while deliveries waited, so that a callback that hangs does not fill the store. When many callbacks hang at once, one can therefore be suspended earlier than in 1.x: with 40 of them at one event a second each, in one process, after about four to six minutes instead of about eight. As each process counts what waits in it, several processes take longer: two of them about five and a half to nine and a half minutes. On a serverless runtime, where `publish()` waits for each attempt, 20 failures in a row are enough, as in 1.x. A delivery the callback acknowledges ends the row, and so does a refresh. Otherwise a callback that stays away gets attempts for 15 minutes, or longer while many others fail too, so `active: false` and `frontmcp_events_suspended_total` come later. So that it holds up the others less meanwhile, all subscriptions that failed more often in a row than one subscriber has slots (from the fifth failure on by default) share the slots of one subscriber, at most a quarter of `concurrency`, in turns; a serverless runtime has no such share. With `events.store.sqlite` or `events.store.redis` a stop of the server ends the attempts to such callbacks and leaves the deliveries to the next process, so a receiver may get one of them again, with the same `webhook-id`. With the default store in memory it gives these attempts one second, and makes none of those that wait for such callbacks: they end with the process, as every pending delivery there. In most cases the store holds more deliveries meanwhile: at one event a second about 260 to 400 for a callback that hangs, where 1.x held about 50, and more while many callbacks hang at once. Watch `pendingDeliveries` of `/readyz`. After a refresh, `failedSince` moves to the first failure since then. A subscription an earlier version suspended stays so until its next `events/subscribe`. To change: a monitor that waits for the suspension to learn of a dead callback reads `failures` and `failedSince` of `listSubscriptions()`, or counts `frontmcp_events_retried_total`. An `EventDeliverHook` that looks for the reason `gone` gets `replaced` instead where a newer subscription has the id.

**Before:**

```typescript
// 1.x: the twentieth failure in a row suspends, however fast it comes
import { SUSPEND_AFTER_FAILURES } from '@frontmcp/sdk'; // 20
```

**After:**

```typescript
// 2.0: 20 failures in a row, and 15 minutes since the first of them
import { SUSPEND_AFTER_FAILURES, SUSPEND_AFTER_MS } from '@frontmcp/sdk'; // 20 and 900_000
```

**Automatic fix:** no

## BC2-349: A text that a pattern takes too long to match is refused

**Package:** `@frontmcp/adapter-openapi`, `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/utils` | **Category:** change | **Severity:** medium

Texts of a caller are matched with the patterns of a JSON Schema (`pattern`, and the names of `patternProperties`) only when that takes a bounded time. A pattern that is sure to take a time in proportion to the text, such as `^[A-Za-z0-9+/=]*$`, takes a text of any length. For any other pattern, 2.0 counts the steps up to the first match before it matches a text: all texts of one call can take 200,000,000 steps together, about a second. Above that the call is refused, and the message names the text, its length and the pattern. Each schema that can apply to a text counts, and one that several branches refer to counts for each of them. Reading a pattern counts too, so many large patterns in one schema count together. Usual texts stay far below it: a list of thousands of items passes `^[^,]+(,\s*[^,]+)*$`. What does not match can take many more steps: `[a-z]+@` takes about 11,000 letters without an `@`, and `^([^,]+,?)+$` about 20 letters with `,,` after them.

| Texts                                                                                                                                                                      | Above the limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The arguments of a tool, an agent, a job, a workflow, a prompt or a resource template whose schema is a JSON Schema or a TypeBox schema, also from a package (`App.esm()`) | the call fails with `INVALID_INPUT`, which names the field                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| The output of such a tool, agent or job                                                                                                                                    | the call fails as for any output that does not match its `outputSchema`                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The answer to an elicitation, whatever library its schema is of                                                                                                            | the answer is refused with `INVALID_INPUT`. The patterns of a Zod schema count with their flags, and on both sides of a `pipe()`, for the text as it came. What `.trim()`, `.toLowerCase()`, `z.coerce.string()` or a transform makes of it is not counted, nor is the `hostname` of `z.url()`: use a simple pattern there, such as `^[a-z]+$`                                                                                                                                               |
| The arguments of an OpenAPI tool or a Skilled OpenAPI operation                                                                                                            | the call fails with `INVALID_INPUT`, and no request goes out. Every pattern is checked here: those with nested or overlapping repetition were left to the API                                                                                                                                                                                                                                                                                                                                |
| The value of a `matches` condition of `authorities`                                                                                                                        | the condition can't be decided, so access is denied                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| The answer of a Skilled OpenAPI operation                                                                                                                                  | the request has been made, so the answer is given on: it is checked with its output schema without the patterns that are not sure to take a time in proportion to the text, and without what depends on them: the schema that `patternProperties` has for the names of such a pattern and the `additionalProperties` beside it, `maxContains` where the `contains` has such a pattern, and that no second branch of a `oneOf` takes the answer where one has. A debug line names the pattern |
| The answer of a remote MCP server, or of an OpenAPI tool, where the client in this process (`App.remote()`, `connect()`) checks it with its `outputSchema`                 | the answer is given on without this check, and a debug line names the pattern                                                                                                                                                                                                                                                                                                                                                                                                                |
| A `regex()` of a Zod schema, or a schema of another library, other than for an elicitation                                                                                 | no limit: that library matches it                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

At the start, a warning names the patterns that are found to take too long for a text of 1,000 characters. The search tries texts that repeat one character or two, so a pattern without a warning can still reach the limit with another text. It has one end for all schemas of a server, so a document with many patterns can get fewer warnings. To change: write the pattern so that it can take a text in one way only, `^[^,]+(,[^,]+)*,?$` for `^([^,]+,?)+$`, and anchor it at its start, `^[a-z]+@` for `[a-z]+@`. Or check the text in the entry's own code. The limit is the same in Node.js, a Worker and a browser. The steps are counted only where each `$ref` that applies is of one of two forms. The first is `#` or a JSON Pointer to a part of the same schema, such as `#/$defs/name`, with `~1` for a `/` and `~0` for a `~` in a name, and with `%` escapes or without them. A name with a `%`, a `#`, a tab, a line break or a line separator is not one of these, nor is one that is the same as another name beside it once the escapes of both are read. An invisible character, or a space at the end, has to be written as its `%` escape. The second is a plain name of letters from A to Z, digits, `_` and `-` that is the `$id` of one part, as TypeBox writes a recursive type, where no name above that part has a `/`, `~`, `%` or `#`. For an elicitation, and for an answer that `output.budget` shortens, it is `#` or `#/$defs/name`, where a `%` in the name means itself. A schema that has a pattern which is not sure to take a time in proportion to the text, and applies another form of `$ref`, a `$dynamicRef` or a `$recursiveRef`, takes no value: the message and a warning at the start name the keyword and its place. That includes a `$ref` with the URL that is the `$id` of another part, and a plain name in a schema where any `$id` is a URL or has a dot: give the whole schema a plain name as its `$id` or none, or put the part into `$defs` and refer to it with `#/$defs/name`. It includes a pointer in a part that has an `$id`, such as the `#/properties/a` that some generators write, and a pointer that is the `$id` or `$anchor` of a second part: leave these out. What stands in `examples`, `example`, `default`, `const`, `enum` or a keyword of your own, such as `x-ui`, is no reason for it, also where it looks like a reference, unless its `$id` is that same pointer or name. Without such a pattern, these schemas are taken as before. A tool of a remote MCP server whose `outputSchema` has such a pattern and reference, or a `$ref` to another tool's schema, can still be called: its answers are given on without the check, and a warning says why. The same holds for a `$ref` to the value of a `const` or an `enum`, and for a `$schema` other than 2020-12, 2019-09, draft-07 or draft-06, which 1.x checked as draft-07.

The reads of a value are counted too. Of a wrong value, the error names up to 20 problems and how many more there are; above 15,000 reads, only the first ones. Where a schema has a `$ref`, there is a limit: 3,000,000 reads, or 300,000 in a Worker and a browser, and up to 3,000,000 more for a value with many parts. An ordinary value takes a few for each of its parts, and more where a schema has hundreds of names or of `enum` values. Above the limit, a call is refused with `the value is not checked`, and an answer that `App.remote()` or `connect()` checks is given on. The output of a tool, an agent or a job of this server fails the call, as one that does not match its `outputSchema`: return fewer items at a time, or write the `outputSchema` without a `$ref`. A `$ref` to the value of a `const` or an `enum`, or to all schemas of a keyword such as `$defs`, is refused, except for a tool of a remote MCP server, as said above: refer to one schema, as in `#/$defs/name`. That includes a schema of your own with the name of such a keyword outside of `$defs`, such as `#/components/schemas/properties`: give it another name. In `not` and `if`, `contains` and `uniqueItems` are now also checked beside a tuple that the list has no items for. On Node.js, a schema whose `$id` is the address of a meta-schema, such as `https://json-schema.org/draft/2020-12/schema`, is refused: that address belongs in `$schema`. And a text with a space such as U+3000 in its host is no `url` there.

Where a schema of Zod 4.5 or later checks the input, large inputs, and smaller ones with many levels, name their first problems only, and the last entry says that there can be more. All others name every problem, as before, and so do some schemas, such as compiled ones. A function given to `.superRefine()` or `.check()`, or a transform with a second parameter, is not called for a value with more than 4,000 problems, or fewer in a value with many levels: the value is refused. In an option of a union, or before a `catch()`, it is called and gets them all; with far more problems at the same time, the value is refused then too. If the items of a list have an async check in an option of a union, or before a `catch()`, the problems of all items count together. An async check behind the union or the `catch()` has no such limit. A function given to `.catch()` is called, but gets the first 4,000 problems only, or fewer in a value with many levels, so what it returns can differ from what Zod alone gives. Problems that a function of your own adds to the items or fields of that value count too. A recursive schema, where a part leads back to the whole, reads about 160 to 250 levels of a value, or fewer, large or small. The number depends on the schema, as it counts schemas that run inside of each other, and is lower where the call stack is small, as in a web worker. A deeper value is refused with "the value has too many levels". So is one for a tool of a package whose JSON Schema leads back to itself. A part that takes any value, such as `z.any()`, has no such limit. To change, for a value with more levels: send it flat, such as a list whose entries name their parent, or take that part with `z.any()` and check it in the entry's own code.

**Before:**

```typescript
{ type: 'string', pattern: '^([^,]+,?)+$' } // 2.0 refuses a list of seven words with ',,' at its end
```

**After:**

```typescript
{ type: 'string', pattern: '^[^,]+(,[^,]+)*,?$' } // takes the same texts, of any length
```

**Automatic fix:** no

## BC2-350: A webhook delivery outlasts a longer outage of its callback

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a webhook delivery is attempted five times within 15 seconds, so an outage of its callback of half a minute loses events. In 2.0 the waits between the attempts are 5 seconds, 20 seconds, 80 seconds and 5 minutes, each less a random part of up to half, on a server that does not set `events.webhook.delivery.backoffMs`: the fifth attempt is made about 3.4 to 6.75 minutes after the first. A delivery whose first attempt failed arrives later, as the second one is made after 2.5 to 5 seconds, not after half a second to one, and it is stored for longer: at one event a second about 310 deliveries while a callback refuses, where 1.x held about 7 before it suspended the subscription. With `backoffMs` set, the wait starts there and doubles with each attempt up to `maxBackoffMs` (60 seconds), as in 1.x. `maxBackoffMs` alone shortens the new waits. A wait no longer goes past the end of `retryWindowMs`: the last attempt is made then. The deliveries of a suspended subscription wait for its next `events/subscribe` in 2.0, and that time does not count against `retryWindowMs`; in 1.x they are given up 15 minutes after their first attempt, also while the subscription is suspended. They start within 30 seconds after the refresh (on a serverless runtime during a later `publish()`), in the order they were queued, so a callback can get events as old as its subscription, and until then they count in `pendingDeliveries` of `/readyz`: up to about 1,600 for each event a second for a callback that hangs for hours while its client refreshes the subscription. They are dropped when the subscription ends. An item of `check()` with an `eventId` is delivered to a SEP-3415 subscription with the same `webhook-id` each time it is queued, and so is a published event that is published again with its `eventId`; in 1.x an item got a new one each time. A subscription that ended and is made anew gets new ones, so its receiver takes a replay. To change: a server that wants the waits of 1.x sets `backoffMs: 1000`. A receiver that must not act on an old event compares its `timestamp`. A `check()` gives each event an `eventId` of its own, since a receiver that deduplicates on `webhook-id` takes a second event with the same one for a repeat.

**Before:**

```typescript
// 1.x: waits of 1, 2, 4 and 8 seconds between the five attempts
const events = { webhook: { delivery: { maxAttempts: 5 } } };
```

**After:**

```typescript
// 2.0: waits of 5, 20, 80 and 300 seconds; for those of 1.x, set backoffMs
const events = { webhook: { delivery: { maxAttempts: 5, backoffMs: 1000 } } };
```

**Automatic fix:** no

## BC2-353: Which credential is sent where an OpenAPI operation offers several

**Package:** `@frontmcp/adapter-openapi` | **Category:** change | **Severity:** low

With `authProviderMapper`, an operation with alternatives gets the credential of one alternative: the first one in the document for which the functions return every credential, or else the first one with a value of theirs that the other sources complete, or else the first one that these fill alone, in 2.0 if possible without the tool input. For an API that needs an app key with every request, set it in `additionalHeaders`. An operation that needs several API keys gets each of them, and the value for an `openIdConnect` scheme is sent as a bearer token. This holds from 1.15.12 on too, but for the tool input and for two schemes in one header (BC2-354). To change: compare the credentials that the API gets for the operations with more than one entry in `security`. Where it needs two together, name both in one requirement of the document, with `loadOptions.overlays` if it is not yours, or set the one that is the same for every caller in `additionalHeaders`.

**Before:**

```typescript
// security: [{ UserToken: [] }, { AppKey: [] }]
OpenapiAdapter.init({ name: 'desk', url, baseUrl, authProviderMapper: { UserToken: tokenOf, AppKey: () => appKey } });
```

**After:**

```typescript
// 2.0 sends one of the two; a key that the API needs with every request goes into additionalHeaders
const additionalHeaders = { 'X-App-Key': appKey };
OpenapiAdapter.init({ name: 'desk', url, baseUrl, additionalHeaders, authProviderMapper: { UserToken: tokenOf } });
```

**Automatic fix:** no

## BC2-354: An OpenAPI operation is called only with every credential it needs

**Package:** `@frontmcp/adapter-openapi` | **Category:** change | **Severity:** medium

A tool of the OpenAPI adapter calls its operation only with every credential the operation needs. Where its `security` has alternatives, that is every credential of one of them. Otherwise the call fails with `Authentication required for tool '…'`, which names the missing schemes, and nothing is sent.

- **What counts:** the credentials of `authProviderMapper`, `securityResolver`, `staticAuth`, `passthroughCallerToken` and the tool input, and what `additionalHeaders` and `headersMapper` set. The MCP client's token is used only without `staticAuth`, and when no `authProviderMapper` function returned a credential.
- **The form of a header:** a header that `additionalHeaders` or a `headersMapper` sets counts only in the form its scheme names, such as `Bearer …` for a bearer scheme. For an API that takes `token …` there, make the scheme an API key with an overlay (`loadOptions.overlays`): `{ target: '$.components.securitySchemes.UserToken', update: { type: 'apiKey', in: 'header', name: 'Authorization' } }`. The credential is then the whole text, also where `authProviderMapper` returns it.
- **What does not count:** a credential for an alternative that stays incomplete. It is not used for another alternative, and is not sent. So of `staticAuth`, only what the chosen alternative needs goes out, also of the cookies that the schemes of the operation name. `additionalHeaders` go out with every call.
- **Two schemes of one alternative in the same header**, such as `Authorization`: a request has that header once, so one credential counts for both where it has the form of both, such as a bearer token for `oauth2` and `openIdConnect`. Where the forms differ, as for bearer and basic, both need a credential, and one of them is sent. An API key in that header does not count for another scheme, whatever its text is. Where `additionalHeaders` or a `headersMapper` sets an API key in that header, the call is refused, also where the other scheme has a credential: give the key with `staticAuth.apiKeys` or `authProviderMapper`. With `passthroughCallerToken`, return both from `authProviderMapper`.
- **An operation that can be called without a credential** (`security: []`, or `{}` as an alternative) is also called without one, except where a function of `authProviderMapper` returned a credential and `additionalHeaders` fill an alternative, unless they replace the only returned one with a credential of another form.
- **An alternative with a client certificate** (`mutualTLS`) counts only where `staticAuth` or `securityResolver` has a `clientCertificate`: with it you say that your HTTP client presents the certificate, which the adapter does not hand to it. A missing one is not checked where `security` has one entry, or where none of its entries names another scheme.
- **`headersMapper`** can run several times for one call: where a request lacks a credential, also one that the mapper took out, it runs again for the request of the next alternative. Where a function of `authProviderMapper` returned a credential, only the first complete alternative is tried, or a request whose credentials all come from the mapper. Where no alternative is complete, each one that has a credential is tried, and the mapper can complete it, also one with a credential of `staticAuth`. That ends where the mapper takes out a value of `authProviderMapper`, or replaces it with one of another form. After a credential of `securityResolver` or the client's token was taken out, the next alternative can use the tool input. An alternative that is complete before the mapper runs goes before one that the mapper would complete.
- **`resolveToolSecurity()`** throws the same error where a credential is missing. It does not count what a `headersMapper` would set, does not check a header that an API key shares with another scheme against `additionalHeaders`, and has no option `deferCredentialCheck` any more: call it once your own credentials are in one of the options above, or catch the error.

To change: return the missing credential from `authProviderMapper`, or set it with `additionalHeaders` or `headersMapper`. Where the document asks for a credential that the API does not need, take its scheme out with an overlay (`loadOptions.overlays`). Verify: one operation of each kind of `security` in the document answers.

**Before:**

```typescript
// GET /reports has `security: [{ UserToken: [], AppKey: [] }]`
OpenapiAdapter.init({
  name: 'desk',
  url,
  baseUrl,
  authProviderMapper: { UserToken: tokenOf, AppKey: () => undefined },
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'desk',
  url,
  baseUrl,
  authProviderMapper: { UserToken: tokenOf, AppKey: () => appKey },
});
```

**Automatic fix:** no

## BC2-355: A remote app needs its static credential when the server starts

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A server does not start while a remote app has `remoteAuth` mode `'static'` and the `value` of its `credentials` is empty or blank, for every `type`. The error names the app and the field, and never the value: `Remote app "crm": remoteAuth.credentials.value must be a string that is not empty or blank.` The same holds for `Tool.remote()`, `Resource.remote()` and `Prompt.remote()`, whose error names the entry. With mode `'mapped'`, a call whose mapper returns a blank `value` fails with `RemoteAuthError`, as with an empty one.

To change: set the environment variable that the credential comes from wherever the server starts, and where `frontmcp build` runs, which starts the server to write `frontmcp.manifest.json`. Without it, `cli` and `mcpb` builds stop, and the others write no `frontmcp.manifest.json`. For a remote that also answers without a credential, leave `remoteAuth` out while there is none.

For a class with `@FrontMcp()`, the credential is checked when its module is loaded, so also in a unit test that imports it, and before a secret that is fetched between the import and the start. Load the secret before the import, or build the configuration after it as a plain object, for `FrontMcpInstance.bootstrap(config)`.

**Before:**

```typescript
App.remote('https://crm.example.com/mcp', {
  remoteAuth: { mode: 'static', credentials: { type: 'bearer', value: process.env['CRM_TOKEN'] ?? '' } },
});
```

**After:**

```typescript
// for a remote that also answers without a token; for any other, set CRM_TOKEN where the server starts
const token = process.env['CRM_TOKEN'];
App.remote('https://crm.example.com/mcp', {
  remoteAuth: token ? { mode: 'static', credentials: { type: 'bearer', value: token } } : undefined,
});
```

**Automatic fix:** no

## BC2-356: FrontMCP takes Zod 4.6.1 or later

**Package:** `@frontmcp/lazy-zod`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

`@frontmcp/lazy-zod`, which comes with `@frontmcp/sdk`, has the peer `zod` `^4.6.1`. The project needs that version, and one copy of it. Beside a `zod` that a package.json pins to an older one (`4.6.0`, `~4.5.0`):

- **npm** refuses the install (`ERESOLVE`) where the project lists `@frontmcp/lazy-zod` or a package that has it as a peer, such as `@frontmcp/testing`, `@frontmcp/react`, `@frontmcp/adapters` or `@frontmcp/plugin-remember`. With `@frontmcp/sdk` alone it installs a second Zod for the SDK.
- **Yarn and pnpm** warn, and install the older one.

`frontmcp upgrade` (Phase 2) raises a `zod` that a package.json lists to `^4.6.1`, or a pin to `4.6.1`, and lists other forms, such as `4.x`, for you to change. By hand: `npm install zod@^4.6.1` (`yarn add` or `pnpm add` with the same specifier). Then `npm ls zod` (`yarn why zod`, `pnpm why zod`) shows one version, 4.6.1 or later. Beside a pin to `4.6.1`, `@frontmcp/uipack` has a newer one of its own.

**Before:**

```json
{ "dependencies": { "@frontmcp/sdk": "^1.15.0", "zod": "4.6.0" } }
```

**After:**

```json
{ "dependencies": { "@frontmcp/sdk": "^2.0.0", "zod": "^4.6.1" } }
```

**Automatic fix:** no

## BC2-357: An unknown key in jobs.store or idempotency.store stops the start

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A server does not start while `jobs.store` or `idempotency.store` has a key the option does not know. The error names the key and the ones that exist: `jobs.store has no key "host". Its keys are type, redis, sqlite, cloudflareD1, cloudflareDurableObject, keyPrefix`. In 1.x a key of `jobs.store` is dropped without a word, and so is one of `idempotency.store` in a release candidate of 2.0: the runs or the results go to the top-level `redis` or `sqlite`, or stay in memory. In 2.0 `type` is a key of both options, and takes `'redis'`, `'sqlite'`, `'cloudflare-d1'` or `'cloudflare-durable-object'`: any other value stops the start too, and so does a `type` that does not fit the block beside it. `type: 'redis'` beside `redis`, and `type: 'sqlite'` beside `sqlite`, is accepted.

To change: put connection fields into `redis`, and call a key prefix `keyPrefix`. `{ type: 'memory' }`, and `type: 'redis'` or `type: 'sqlite'` without its block, used a top-level `redis` or `sqlite` in 1.x. To keep using the top-level `redis` or `sqlite`, remove `type`, or the whole `store`. `store: false` keeps runs and results in memory. The runs and results from before stay where they were. On Cloudflare Workers `jobs.admission.memoryMb` stops the start too, since a Worker does not tell how much memory is free: in 1.x no job started with it there. Set `jobs.admission.concurrency` instead. With `jobs.store` on D1 or a Durable Object that is the number for all isolates together, counted in the store, and `scope: 'process'` stops the start.

**Before:**

```typescript
@FrontMcp({
  jobs: { enabled: true, store: { host: 'cache.internal', prefix: 'desk:jobs:' } }, // 1.x: starts, and drops both keys
})
```

**After:**

```typescript
@FrontMcp({
  jobs: { enabled: true, store: { redis: { host: 'cache.internal' }, keyPrefix: 'desk:jobs:' } },
})
```

**Automatic fix:** no

## BC2-358: A Cloudflare Worker reports the provider cloudflare

**Package:** `@frontmcp/utils`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

In a Cloudflare Worker, local (`wrangler dev`) and deployed, `this.runtimeContext.provider` is `'cloudflare'`; in 1.x it is `'bare'`. `availableWhen.provider` matches that value, so a Worker offers the tools, resources, prompts, skills, agents, channels and events limited to `['cloudflare']`, and no longer those limited to `['bare']`.

To change: add `'cloudflare'` to the `provider` list of each entry a Worker should keep. Two tools, prompts, channels or events that share a name, and are now both available in a Worker, fail startup; tools and prompts only when one app, or the server, declares both (BC2-015). `FRONTMCP_PROVIDER` still wins over the detection: `FRONTMCP_PROVIDER = "bare"` in the `[vars]` of `wrangler.toml`, which reach `process.env` by default, keeps the 1.x value.

**Before:**

```typescript
// 1.x: a Cloudflare Worker offers it
@Tool({ name: 'export_report', inputSchema: {}, availableWhen: { provider: ['bare'] } })
```

**After:**

```typescript
// 2.0
@Tool({ name: 'export_report', inputSchema: {}, availableWhen: { provider: ['bare', 'cloudflare'] } })
```

**Automatic fix:** no

## BC2-361: A session on a Worker is known to what is kept per session

**Package:** `@frontmcp/sdk`, `@frontmcp/edge` | **Category:** change | **Severity:** medium

A Worker with `sessions` keeps each session of a client on a protocol version before 2026-07-28 in a Durable Object. A request to such a session is known by it, as on Node: `this.context.verifiedSessionId` is the session's id, and what is kept or counted per session belongs to that session. In 1.x it was undefined on a Worker, and what is kept per session was kept for the signed-in user, over all their sessions.

A session does not find these values from before the upgrade:

- the `session` and `tool` memory of `@frontmcp/plugin-remember`;
- secrets of `this.secureStore` with the scope `session`, and credentials of auth providers with the scope `session`: the user connects again;
- approvals of a tool for the session, and denials recorded for it: the tool asks for an approval again. Those recorded for the user still hold;
- answers kept by `@frontmcp/plugin-result-handles`, runs that CodeCall paused, and values its scripts kept with `keep()`: a paused run starts again;
- a question that waits for its answer through `sendElicitationResult`: the tool asks again.

They stay under the user's key, where the user's requests without a session (MCP 2026-07-28) find them, until their TTL ends. To delete them earlier, or where they have no TTL: `eraseOwner({ userId, issuer, tenant })` of `RememberEraserToken` erases all memory of a user, and in a request without a session `this.secureStore.delete(key)`, `this.authProviders.revoke(name)` and `this.approval.revokeApproval(toolId)` delete the others.

Also as on Node:

- **Limits.** `partitionBy: 'session'` counts each session alone, signed in or not, and so do CodeCall budgets for callers who aren't signed in. A limit per person needs `'userId'` or `'caller'`. `throttle.global` is counted before the session is known, so there `'session'` still counts per user on a Worker.
- **Skills.** `skills/load` with `activateSession: true` limits the session to the tools of the skill. In 1.x it answered `activated: false` on a Worker.
- **Approvals.** `this.approval.revokeApproval(toolId)` ends the approvals for the user and for the session it is called in, not one given for another session.
- **`CONTEXT` providers.** A session has one instance, which lasts from one request to the next, unless the provider injects `FRONTMCP_CONTEXT`. Keep nothing in it that belongs to a single request.
- **`channel-reply`.** A session replies to a message it received, named by its `reply_token`, from a channel it is subscribed to. `channels.replyRequiresSubscription: false` holds for requests without a session.
- **The end of a session.** A `DELETE` runs the providers' `onSessionEnd()`, so Remember erases the session's memory. When a session expires, they run only if its Durable Object is still in memory, and Cloudflare evicts an idle one after a minute or two: give what you keep per session a TTL, or set Remember's `retention`.

If you go back to 1.x, what 2.0 kept of the open sessions (client info, capabilities, subscribed URIs, log level and active skills, but no token) stays in the storage of their Durable Objects, which 1.x neither reads nor deletes; deleting the class of these objects deletes it with all sessions ([Cloudflare's steps](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)).

**Before:**

```typescript
// 1.x: on a Worker with a shared `throttle.storage`, 10 calls a minute for a user, over all their sessions
@Tool({
  name: 'export',
  rateLimit: { maxRequests: 10, windowMs: 60_000, partitionBy: 'session' },
})
```

**After:**

```typescript
// 2.0: 'session' counts each session alone, 'caller' each person. Each session has an instance of its own, so a limit
// over several sessions also needs a shared `throttle.storage`, such as `{ type: 'cloudflare-durable-object' }`
@Tool({
  name: 'export',
  rateLimit: { maxRequests: 10, windowMs: 60_000, partitionBy: 'caller' },
})
```

**Automatic fix:** no

## BC2-362: An edge runtime prints no sign-in token and no inbox link

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

On an edge runtime, such as a Cloudflare Worker or its Durable Objects, stderr is a log that others read. A server there never prints the startup token of people sign-in (`http.auth.people`) nor the link to the question inbox, also with `startupToken: 'stderr'` and `inboxLinks: 'stderr'`:

- The start logs that the token is not printed, and names the method that makes sign-in codes: a warning with `startupToken: 'stderr'`, else at level `info`.
- `printQuestionInboxLink()` fails with `ElicitationNotSupportedError`, which names the same method.

Make a code in a tool or a route of your own, and send it to the person yourself, such as by email or chat. The person enters it at `/_frontmcp/people/login`. With persistent questions in Cloudflare D1 or a Durable Object store, use `await this.get(LoopbackTokenAuth).issueCode({ subject })`; with another store, such as the SQLite of a Durable Object, `this.get(LoopbackTokenAuth).createCode({ subject })`. That code works only where one Durable Object serves every request; otherwise keep the questions in D1 or a Durable Object store. On Node.js both options work as documented.

**Before:**

```typescript
printQuestionInboxLink(this); // inboxLinks: 'stderr'
```

**After:**

```typescript
const subject = questionSubjectOf(this.context.authInfo);
const { code } = await this.get(LoopbackTokenAuth).issueCode({ subject }); // questions in D1 or a Durable Object store
await sendToPerson(subject, code); // your own mail or chat
```

**Automatic fix:** no

## BC2-363: authorities and authorize() of an event also run before each retry of a webhook delivery

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Before each retry of a webhook delivery, on every runtime, the event's `authorities` and then its `authorize()` are asked whether the owner of the subscription may still get the event. They run as they do on a publish: in a request of the owner, with the stored `subscriber` and arguments, and without a token or headers. Together they have `events.webhook.delivery.timeoutMs` (10 seconds) to answer. A delivery has up to four retries (`events.webhook.delivery.maxAttempts`, 5 attempts), so `authorize()` may be called several times for one delivery. The first attempt is checked too when it comes later than `events.subscriptions.reauthorizeEveryMs` (5 minutes) after the last check.

- **A refusal** (the rule denies, or `authorize()` throws an `EventForbiddenError` or another `PublicMcpError`) ends the subscription and drops the delivery.
- **A check that cannot be made** (`authorize()` throws any other error, needs the owner's token, or does not answer in time) refuses nothing: the last check holds until it is older than `reauthorizeEveryMs`. After that the delivery is kept, without using an attempt, and waits until a check can be made or the client refreshes the subscription.
- **A hook that takes long:** an attempt whose hook of `events:deliver` needs longer than `timeoutMs` and 30 seconds is not waited for any longer, and the event is sent again, also when the callback already took it.

To change: let `authorize()` answer from data the server can read without the owner's request, such as the owner's stored claims or an upstream asked with the server's own credentials. Let it answer quickly, as the delivery waits for it, and let it change nothing, as it may be called several times for one delivery.

**Before:**

```typescript
const invoicePaid = event({
  name: 'invoice.paid',
  inputSchema: { accountId: z.string() },
  payloadSchema: { invoiceId: z.string() },
  // needs the token of the owner's own request, which a retry does not have
  async authorize({ accountId }) {
    await this.callTool('crm:get_account', { accountId });
  },
});
```

**After:**

```typescript
const invoicePaid = event({
  name: 'invoice.paid',
  inputSchema: { accountId: z.string() },
  payloadSchema: { invoiceId: z.string() },
  // answers from what the server can read itself, and may run several times for one delivery
  async authorize({ accountId }, subscriber) {
    if (await memberships.has(accountId, subscriber.sub)) return;
    throw new PublicMcpError('not a member of this account', 'NOT_A_MEMBER', 403);
  },
});
```

**Automatic fix:** no

## BC2-364: Used DPoP proofs are kept in the server's shared store, and refused while it does not answer

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

For a server that a release candidate of 2.0 runs with `auth.dpop` or `files`; 1.x has neither option. Each DPoP proof is accepted once, so the server keeps the ones it accepted. In `transparent` mode a release candidate keeps them in the top-level `redis` when that is a Redis server, else in the memory of each instance. In 2.0 they go to the first store the server has of the ones that keep its signed requests: the Redis of `jobs.store`, the top-level `redis` (Upstash too), the Redis of `events.store`, the SQLite of `jobs.store`, the top-level `sqlite`, the SQLite of `events.store`, the D1 database or Durable Object of `jobs.store`, `events.store` or `idempotency.store`, and last the Redis or SQLite of `idempotency.store`. `local` and `remote` mode keep them in `auth.tokenStorage` as before, and use the same list when that is in memory or cannot write a key for one caller only.

What changes, on Node.js as on Cloudflare Workers:

- **One more write per request:** when the proofs were in memory and the server has such a store, each request with a DPoP-bound token writes one key there, which expires after about 6 minutes.
- **Another Redis:** a server in `transparent` mode with a top-level `redis` and another Redis in `jobs.store` keeps its proofs in the Redis of the jobs.
- **A store that is down refuses requests:** while the store of the proofs fails, or does not answer within 5 seconds, a request with a DPoP-bound token gets `503` with the code `DPOP_PROOF_NOT_CHECKED`, and the log says `The store did not say whether a DPoP proof was used`. It is no `401`, as a release candidate answers when that is the top-level `redis` or `auth.tokenStorage`, so a client does not sign in again: it retries with a new proof. Requests with bearer tokens do not ask the store.
- **Uploads of the files extension:** a server with `files`, with or without `auth.dpop`, marks each used upload `requestState` where it keeps its signed requests; a release candidate marks it in the top-level `redis` or `sqlite`, under another key, else in memory. While the store does not answer, the retry gets the code `UPLOAD_NOT_CHECKED` and the tool does not run. The two versions do not read each other's marks, so a state used at one can be used once more at the other, also after the update, for as long as it lives: `uploadTtl` (3,600 seconds by default), and twice that for a call with several files.
- **During the update:** the two versions do not read each other's keys. While instances of both run, a proof used at one can be used once more at the other, for as long as it is valid. To avoid that, stop the instances of the release candidate and wait 661 seconds before the new ones start. That is twice the longest `proofMaxAgeSeconds` (300, the default), since a proof may be dated that far ahead, and 61 seconds for clocks that differ by up to a minute. With a shorter `proofMaxAgeSeconds`, wait twice its value plus 61 seconds. Signed requests keep their place and their keys, except on a server whose only store is `idempotency.store` on Redis or SQLite: it kept them in memory, and now keeps them in that store. For signed requests a Redis `auth.tokenStorage` comes before the SQLite files, and any other `auth.tokenStorage` after the D1 database or Durable Object, since one such as Cloudflare KV cannot write a key for one caller only.

To change: nothing, when that store is as available as the server has to be. Otherwise name the store to use in an option that comes earlier in the list. A server without any store starts as before; where instances come and go, such as on a Worker, its log warns that each instance keeps the proofs by itself, and names the way out: `idempotency: { store: { type: 'cloudflare-d1' } }`, which needs no idempotent tool.

**Before:**

```typescript
// 2.0 release candidate, on a Cloudflare Worker: each isolate remembers the proofs it accepted
@FrontMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'transparent', provider: 'https://auth.example.com', dpop: { required: true } },
})
```

**After:**

```typescript
// every isolate reads the proofs the others accepted
@FrontMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'transparent', provider: 'https://auth.example.com', dpop: { required: true } },
  idempotency: { store: { type: 'cloudflare-d1' } }, // or 'cloudflare-durable-object'; needs no idempotent tool
})
```

**Automatic fix:** no

## BC2-365: Idempotent results and waiting elicitations are kept per server name

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Servers that share a Redis, SQLite, D1 or Durable Object store keep the results of `idempotent` tools and the elicitations that wait for `sendElicitationResult` apart: by default their keys name the server (`info.name`), as those of its sessions do (BC2-285). 1.x keeps no results of `idempotent` tools, so what this entry says about them is for a server that ran a release candidate of 2.0.

| State                                                        | Default prefix before | Default prefix in 2.0     |
| ------------------------------------------------------------ | --------------------- | ------------------------- |
| Results of `idempotent` tools                                | `mcp:idempotency:`    | `mcp:idempotency:<hash>:` |
| Elicitations, on `elicitation.redis` or the server's `redis` | `mcp:`                | `mcp:elicit:<hash>:`      |
| Elicitations, elsewhere                                      | `mcp:elicit:`         | `mcp:elicit:<hash>:`      |

`<hash>` is the first 16 hex digits of the SHA-256 of `server:<info.name>`. A prefix that you set stays as it is: `idempotency.store.keyPrefix` for the results, and the `keyPrefix` of `elicitation.redis`, else of the server's `redis`, for the elicitations. There `mcp:` counts as the default, also where it is written out.

After the update a server does not find what it kept under the old prefix:

- On a server updated from a release candidate, a call that a client repeats with the idempotency key of a call before the update **runs again**. A result is kept for 24 hours, or the `ttl` you set. To keep the results, set `idempotency.store.keyPrefix` to `mcp:idempotency:` on one server of the store, and leave it: new results go there too, so without it the last ones would be lost again. `idempotency.store` needs nothing else for it: the results stay in the server's `redis` or `sqlite`.
- An answer to an elicitation that waited during the update finds nothing pending, and the client calls the tool again. An elicitation waits five minutes by default, so let the open ones end first.

Replace all instances of a deployment at once, and give them the same `info.name`, with no pod name or colour in it. Servers of one name still share these keys, also those that kept the name of a template (`Demo 🚀` in what `frontmcp create` wrote before 2.0) or have an empty one: give each its own name, or a prefix each. The endpoints of one server (`splitByApp`, a `standalone` app) share its keys as before. Name the new keys in Redis ACL rules and scripts.

**Before:**

```typescript
// two servers on one Redis, both with default settings
redis: { host: 'cache.internal' },
// keys: mcp:fallback:<elicitation>, and on a release candidate mcp:idempotency:<call>
```

**After:**

```typescript
redis: { host: 'cache.internal' },
// keys: mcp:idempotency:<hash>:<call>, mcp:elicit:<hash>:fallback:<elicitation>
// or, on one server updated from a release candidate, its prefix, which also finds the results kept then:
idempotency: { store: { keyPrefix: 'mcp:idempotency:' } },
```

**Automatic fix:** no

## BC2-366: Background tasks on an edge runtime need a place to run

**Package:** `@frontmcp/sdk`, `@frontmcp/edge`, `frontmcp` | **Category:** change | **Severity:** medium

Nothing of a request goes on in an edge isolate after its answer. A server there has background tasks once something runs them: on a Cloudflare Worker `runs: {}`, with a Durable Object for each run. Without it:

- `tasks: { enabled: true }`, and `tasks.strict: true` with a shared store, stop the build and the start with `BACKGROUND_RUNS_UNAVAILABLE`.
- A shared `tasks.storage` alone leaves tasks off. A tool with `taskSupport: 'optional'` runs in its call, and one with `'required'` can't be called.

This also holds for a Worker with `sessions`, whose tasks of older clients ran in the session's Durable Object.

To change: add `runs: {}` to the cloudflare entry of `deployments` (or to `createEdgeMcp()`, with the class `RunDurableObject` exported and bound), set the secret `MCP_SESSION_SECRET`, and use Cloudflare's paid plan. A run may take 14 minutes, and one the platform ends is `failed` and not run again. On Vercel Edge and other edge runtimes, leave `tasks.enabled` out or run the server on Node.js.

On every server, also on Node.js, `this.authInfo.sessionId` in a task of protocol 2026-07-28 is now the ID of its request (`anon:…`, or the `mcp-session-id` that the client sent; undefined with `tasks.runner: 'cli'`), and no longer the key of the task's owner: read who the caller is from `this.auth.user.sub`.

**Before:**

```typescript
// frontmcp.config.ts
deployments: [{ target: 'cloudflare', storage: { d1: {} } }],

// main.ts
@FrontMcp({ tasks: { enabled: true, storage: { type: 'cloudflare-d1' } } })
```

**After:**

```typescript
// frontmcp.config.ts, with the secret MCP_SESSION_SECRET set
deployments: [{ target: 'cloudflare', runs: {}, storage: { d1: {} } }],

// main.ts
@FrontMcp({ tasks: { enabled: true, storage: { type: 'cloudflare-d1' } } })
```

**Automatic fix:** no

## BC2-367: Background jobs on an edge runtime need a place to run

**Package:** `@frontmcp/sdk`, `@frontmcp/edge`, `frontmcp` | **Category:** change | **Severity:** medium

On an edge runtime `execute_job` and `execute_workflow` with `background: true`, and a workflow that a webhook, an event or a schedule starts, are refused with `JOB_RUNNER_UNAVAILABLE` while nothing there runs them, and store no run. Before, the call answered a `pending` run that stopped with the request, or, on a Worker with `sessions`, ran in the session's Durable Object until the platform stopped that.

To change: call with `background: false`, or, on a Cloudflare Worker, add `runs: {}` to the cloudflare entry of `deployments` (or to `createEdgeMcp()`, with the class `RunDurableObject` exported and bound), set `jobs.store` to D1 or a Durable Object, and set the secret `MCP_SESSION_SECRET`. A run there may take 14 minutes with its retries and steps, one the platform ends is `interrupted` and not run again, and one caller may have 16 unfinished runs at a server (`jobs.background.maxRunsPerCaller`).

On every server, also on Node.js, `get_job_status` and `job://runs/{runId}` now show a later attempt of a job as `running`, with its number in `attempt`; `retrying` is only the wait before it.

In TypeScript, `runner.kind` of a `JobRunRecord` is now `JobRunRunner`, which is `JobRunner` or `'durable-object'`: use that type where your code kept the value as a `JobRunner`.

**Before:**

```typescript
// frontmcp.config.ts
deployments: [{ target: 'cloudflare' }],

// main.ts: execute_job { name: 'report', background: true } answers a run that never runs
@FrontMcp({ jobs: { enabled: true } })
```

**After:**

```typescript
// frontmcp.config.ts, with the secret MCP_SESSION_SECRET set
deployments: [{ target: 'cloudflare', runs: {}, storage: { d1: {} } }],

// main.ts
@FrontMcp({ jobs: { enabled: true, store: { type: 'cloudflare-d1' } } })
```

**Automatic fix:** no

## BC2-369: A job given as a script is refused

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

In 1.x, with `jobs.allowDynamicRegistration: true`, `register_job` took a script and answered `success: true`, but the job never ran: each `execute_job` of it failed with `TOOL_EXECUTION_ERROR` (`DYNAMIC_JOB_DIRECT_EXECUTION` in a release candidate of 2.0). In 2.0 a job is declared in code, and a script is refused where it is given. `register_job` answers `SCRIPT_JOB_NOT_SUPPORTED` with what to use instead, and `scope.jobs.registerDynamic()` throws `ScriptJobNotSupportedError`. A script in the `jobs` of an app or a server stops the start.

These are removed: the tools `update_job` and `remove_job` with their classes `UpdateJobTool` and `RemoveJobTool`, `scope.jobs.removeDynamic()`, the errors `DynamicJobDirectExecutionError` and `EnclaveExecutionError`, the types `JobKind.DYNAMIC` and `JobDynamicRecord`, and `saveDefinition`, `getDefinition`, `listDefinitions` and `removeDefinition` of the type `JobDefinitionStore`. `@frontmcp/sdk` no longer names `@enclave-vm/core` as an optional peer (BC2-196). Unchanged: `register_workflow`, `update_workflow` and `remove_workflow`, which work with the jobs of the server, and `jobs.allowDynamicRegistration`, which turns the first two on.

To change: declare the job as a class with `@Job`. To let an agent write and run scripts, use the CodeCall plugin (`@frontmcp/plugin-codecall`), which runs them in a sandbox. To let an agent put existing jobs together, keep `register_workflow`.

**Before:**

```typescript
// 1.x: answers success, but the job never runs
register_job({ name: 'greet', script: "return { text: 'Hello' };" });
```

**After:**

```typescript
// 2.0
@Job({ name: 'greet', inputSchema: {}, outputSchema: { text: z.string() } })
class GreetJob extends JobContext {
  async execute() {
    return { text: 'Hello' };
  }
}

@App({ name: 'desk', jobs: [GreetJob] })
class DeskApp {}
```

**Automatic fix:** no

## BC2-370: Stored questions need a secret in production

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A server with `elicitation.enabled` that keeps its questions where others could read them needs a secret in production, which encrypts the questions and the answers there: in Redis or Upstash, also one found only through environment variables such as `REDIS_URL`, in D1, in a Durable Object, or in a SQLite file that another user can read or replace, or in whose folder another user can write, such as `/tmp`. Without one it does not start: `the redis store needs a secret in production, ...`. In 1.x it stored them unencrypted, and said so only in an info log. The same holds for `elicitation.persistent`. A SQLite file needs no secret when only the user of the server can read and replace it, as with the files the server creates, or when `sqlite.encryption.secret` encrypts its values. On Windows, where a file has no mode that tells, a file the server names needs one of the two.

The secret is `MCP_ELICITATION_SECRET`, else `MCP_SESSION_SECRET`, else `MCP_SERVER_SECRET`, so a server that sets one of them changes nothing. Otherwise set `MCP_ELICITATION_SECRET` to the output of `openssl rand -hex 32`, the same value on every instance. A server that can lose open questions on a restart can keep them in memory instead, with `elicitation.store: false`. Persistent questions that were stored without a secret are not found once one is set: let the open ones be answered first, or the calls ask again.

In development the server starts without a secret, and logs a warning.

**Before:**

```typescript
elicitation: { enabled: true },
redis: { host: 'cache.internal' },
// no secret in the environment: questions and answers are stored unencrypted
```

**After:**

```typescript
elicitation: { enabled: true },
redis: { host: 'cache.internal' },
// environment: MCP_ELICITATION_SECRET=<openssl rand -hex 32>, the same on every instance
```

**Automatic fix:** no

## BC2-371: A secret of only spaces counts as unset

**Package:** `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/plugin-codecall`, `@frontmcp/plugin-remember` | **Category:** change | **Severity:** low

`MCP_SESSION_SECRET`, `MCP_ELICITATION_SECRET`, `MCP_EVENTS_SECRET`, `MCP_CODECALL_SECRET`, `REMEMBER_SECRET`, `MCP_MEMORY_SECRET` and `MCP_SERVER_SECRET`, and the token of `/metrics` (`FRONTMCP_METRICS_TOKEN`), count as unset when they hold only spaces, tabs or line breaks, as `VAULT_SECRET` and `JWT_SECRET` do already. The next variable in line is then used, or the server says that the secret is missing. 1.x encrypted with the spaces.

If a deployment has such a value, set a real secret. Sessions, waiting questions, event subscriptions and stored values from before do not open with it, and clients have to subscribe to events again.

**Before:**

```bash
# used as the secret in 1.x
MCP_SESSION_SECRET="   "
```

**After:**

```bash
# openssl rand -hex 32
MCP_SESSION_SECRET="<64 hex digits>"
```

**Automatic fix:** no

## BC2-372: Session types no longer have a place for provider tokens

**Package:** `@frontmcp/auth` | **Category:** removal | **Severity:** low

The type `StatelessSessionJwtPayload` and the field `tokens` of `StoredSession` (and of `storedSessionSchema`) are removed. No server wrote or read them: the tokens of a user's providers are kept in the token store, each encrypted on its own, and never in a session or its id.

Remove the import and the field. A tool gets a provider's token with `this.orchestration.getToken('<provider>')`.

**Before:**

```typescript
import type { StatelessSessionJwtPayload, StoredSession } from '@frontmcp/auth';

function providerTokensOf(session: StoredSession) {
  return session.tokens;
}
```

**After:**

```typescript
// in a tool
const token = await this.orchestration.getToken('google');
```

**Automatic fix:** no

## BC2-374: The stored tokens of a provider whose issuer changed are deleted

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

The provider tokens kept in `tokenStorage` for `this.orchestration.getToken()` are bound to the authorization server that issued them: the provider's `issuer`, or its token endpoint when it has none. In 1.x, after that server changes in the config, the tokens are no longer used and stay in the store until they expire, for instances that still run with the previous one. In 2.0 the first request of the user deletes them; in a store that cannot compare before it deletes, such as Cloudflare KV, they stay refused until they expire. With the default memory storage, which kept using them after `registerProvider()` with another `issuer`, they are now refused and deleted too.

The user links the provider again, as in 1.x. While instances with the old and the new issuer run side by side on one store, each deletes what the other one's issuer gave, so a user who moves between them is asked to link the provider more than once: replace all instances at once when you change a provider's issuer.

**Before:**

```typescript
// after a restart with another issuer, an instance still on the old one finds its tokens
providers: [{ id: 'crm', issuer: 'https://old-idp.example.com', ... }]
```

**After:**

```typescript
// the first request of a user on an instance with the new issuer deletes them
providers: [{ id: 'crm', issuer: 'https://new-idp.example.com', ... }]
```

**Automatic fix:** no

## BC2-375: On Cloudflare Workers, a call over the limit of a host waits for a free place

**Package:** `@frontmcp/plugin-skilled-openapi`, `@frontmcp/guard` | **Category:** change | **Severity:** low

OpenAPI skills on Cloudflare Workers: a call over `outbound.maxConcurrencyPerHost` waits for a free place. Waiting calls are served in no fixed order.

The wait has no limit of its own, as on Node.js: a call's `timeoutMs` starts once it has its place. `throttle.defaultTimeout` of the server ends a call that waits longer.

On an edge runtime such as Cloudflare Workers, a running call renews its place of a `concurrency` or `globalConcurrency` limit every 5 seconds, which is a write in a shared `throttle.storage`. A production server has such a limit unless it sets its own. A call that ends sooner renews nothing.

To change: raise `maxConcurrencyPerHost` (10 by default) where more calls may run at one host at a time, as below.

**Before:**

```typescript
// up to 10 calls run at one host at a time
SkilledOpenApiPlugin.init({ source });
```

**After:**

```typescript
// up to 20 calls run at one host at a time
SkilledOpenApiPlugin.init({ source, outbound: { maxConcurrencyPerHost: 20 } });
```

**Automatic fix:** no

## BC2-376: A sign-in belongs to the server that started it

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

With a Redis or SQLite `auth.tokenStorage`, or an adapter of your own there, a server writes its `info.name` into what it stores about a sign-in: the pending sign-in, the sign-in at a provider, the authorization code and the refresh token. A record that names another server is not found. 1.15.14 has the same rule (BC-108).

The same holds for what a server signs: the links to authorize an app and to connect a credential, and the cookie that tells who signed in in a browser, name the server that made them, and another server does not accept them, also with the same `JWT_SECRET`.

- **Update all servers that share a store together.** Servers on 1.15.14 name the server in a stored sign-in already, so from there they can be updated one after another, all instances of one server at once. Servers that share a job store still move together (BC2-322). To end the sign-ins from before the update, give each server its own `keyPrefix` or SQLite file. Everybody then signs in again once, and what else the server kept in that store starts empty.
- **All instances of a server need the same `info.name`.** Names are compared exactly, upper and lower case and spaces included. Instances with different names do not find each other's sign-ins, codes and refresh tokens.
- **After a change of `info.name`, everybody signs in again once.**
- **Give each server its own `info.name`.** Two servers with the same name still share these records on one store, and accept each other's links with one `JWT_SECRET`. All projects that `frontmcp create` made before 2.0 have the same name, `Demo 🚀`, until you change it. Where two servers have to keep one name, give each its own `keyPrefix` on Redis, or its own SQLite file, and its own `JWT_SECRET`.
- **A sign-in under way during the update** goes on if the server ran 1.15.14 before. After an earlier version or a release candidate it has to be started again.
- **A link made before the update** to authorize an app leads to the ordinary sign-in, and one to connect a credential is refused: run the tool again for a new one. If you sign a link yourself with `signCredentialResumeToken()`, give it the `info.name` as `server`.

`StorageAuthorizationStore` and `StorageFederatedAuthSessionStore` have a new option, `serverName`. If you create one yourself without it, it finds every record.

To change: give all instances of a server one `info.name`.

**Before:**

```typescript
@FrontMcp({
  info: { name: `desk-${process.env['HOSTNAME']}`, version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'local', tokenStorage: { redis: { host: 'redis' } } },
})
export default class Server {}
```

**After:**

```typescript
@FrontMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'local', tokenStorage: { redis: { host: 'redis' } } },
})
export default class Server {}
```

**Automatic fix:** no

## BC2-377: What servers keep in one store is kept per server name

**Package:** `@frontmcp/auth`, `@frontmcp/guard`, `@frontmcp/plugin-approval`, `@frontmcp/plugin-cache`, `@frontmcp/plugin-codecall`, `@frontmcp/plugin-remember`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

By default, servers that share a Redis, SQLite, D1, KV or Durable Object store keep the state below apart: its keys or records name the server (`info.name`), as those of its sessions on Redis (BC2-285) and of its `idempotent` tools (BC2-365) do.

| State                                                                                  | Keys in 1.x                                | Keys in 2.0                                              | After the update                                                                 |
| -------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Remember plugin                                                                        | `remember:`                                | `remember:<hash>:`                                       | earlier values are read with `encryption.earlierValues: 'rewrite'` (BC2-559)     |
| `this.secureStore`                                                                     | `mcp:secret:`                              | `mcp:secret:<hash>:`                                     | earlier values are read with `encryption.earlierValues: 'rewrite'` (BC2-559)     |
| Approval plugin                                                                        | `approval:`                                | `approval:<hash>:`                                       | a call that was approved or denied before asks again                             |
| Credentials of `authProvidersVault`                                                    | `authproviders:`                           | `authproviders:<hash>:`                                  | users connect them again; a `factory` runs again                                 |
| `this.credentials`                                                                     | `mcp:cred:`                                | `mcp:cred:<hash>:`                                       | back at the next sign-in, or connected again                                     |
| Remembered consent and approved apps                                                   | `remembered-consent:`, `approved-clients:` | `remembered-consent:<hash>:`, `approved-clients:<hash>:` | users are asked once more                                                        |
| Clients registered at `/oauth/register`                                                | no server in the record                    | the server in the record                                 | clients registered before are still known, at every server on the store          |
| Entries of `auth.assertionGrants.registry` and their agents (experimental, new in 2.0) | `wag-registry:`, `wag-agent:`              | `wag:<hash>:wag-registry:`, `wag:<hash>:wag-agent:`      | on a server that ran a release candidate, an administrator adds each entry again |
| Sessions in SQLite                                                                     | `mcp:transport:`                           | `mcp:<hash>:`                                            | clients initialize once more                                                     |
| Tasks of a signed-in caller without a session                                          | no server in the owner                     | the server in the owner                                  | tasks from before are not found                                                  |
| Cache plugin                                                                           | no server in the hashed key                | the server in the hashed key                             | each result is computed once more                                                |
| CodeCall: runs                                                                         | `codecall-runs:`                           | `codecall-runs:<hash>:`                                  | a run from before cannot be read, resumed or cancelled                           |
| CodeCall: values kept with `keep()`                                                    | `codecall-kept:`                           | `codecall-kept:<hash>:`                                  | a script finds no value from before, and keeps it again                          |
| CodeCall: counts of `budgets`                                                          | `codecall-budgets:<budget>`                | `codecall-budgets:<hash>:<budget>`                       | the counts of the current window start anew                                      |
| Rate limits (`throttle`)                                                               | `mcp:guard:`                               | `mcp:guard:<hash>:`                                      | the counts start anew                                                            |

The keys come after the prefix of the store itself, where it has one. `<hash>` is the first 16 hex digits of the SHA-256 of `server:<info.name>`; `serverKeyPart(name)` of `@frontmcp/sdk` returns it.

**To keep the keys of 1.x**, set the prefix of 1.x on one server of the store, and leave it: `keyPrefix: 'remember:'` for the Remember plugin, `auth.secureStore.keyPrefix: 'mcp:secret:'` (a new option), `namespace: 'approval'` for the Approval plugin, `authProvidersVault.namespace: 'authproviders:'`, `throttle.keyPrefix: 'mcp:guard:'`, and `runs.namespace: 'codecall-runs'`, `keep.namespace: 'codecall-kept'` and `budgets.namespace: 'codecall-budgets'` for the CodeCall plugin. A prefix that you set stays exactly as it is, and nothing else is read then. The other rows have no option. A server that keeps `remember:` or `mcp:secret:` is not kept apart: the servers on the store without a prefix of their own read what it stores, also after the update, and `forgetAll()`, the eraser and `retention` of the Remember plugin there delete it. To keep them apart, set a prefix on those servers too.

What to know before the update:

- **Earlier values of the Remember plugin and of `this.secureStore`** are read by every server on the store that has no prefix of its own set, while it has no newer value for the key. Encrypted ones open only with the option of BC2-559. Once a server sets or deletes the key, the earlier value no longer counts there; the other servers still read it. `forgetAll()`, the eraser and `retention` of the Remember plugin delete the earlier values themselves. 3.0 no longer reads them. To end it before, once all servers are updated and have stored what they need, set `keyPrefix` to the prefix of 2.0, with the hash.
- **Servers of different names** can be updated one after another, except those that share a job store (BC2-322), a cache with `invalidation` (BC2-248) or an `auth.tokenStorage` (BC2-376): update these together. Servers on 1.15.14 name the server in a stored sign-in already, so for an `auth.tokenStorage` they can be updated one after another from there. Until a server is updated, what it stores with the Remember plugin or `this.secureStore` counts as an earlier value for the updated ones, and `forgetAll()`, the eraser and `retention` of the Remember plugin there delete it.
- **Erasing a person** from the Remember plugin: call `eraseOwner()` at each server on the store. A call erases what its server keeps and what is from before 2.0, and returns how many values these were: a number above 0 does not say that the other servers have none. The same holds for `forgetAll()`.
- **`quota` of the Remember plugin** counts what its server keeps and the earlier values that it still reads, each key once. As before, a value from before 2.0 counts once `reindex` has gone over it; until then a person can have more than `maxEntries`.
- **Approvals:** a tool that was denied before asks again, also in a context of `preApprovedContexts`, until it is approved or the denial expires. Update every server on the store: when a server of 1.x clears the approvals and denials of a session, or the expired ones, it clears those of the other servers too.
- **CodeCall:** let paused runs end first. What `review` stores stays under `codecall-approvals:` for all servers: these are marks with ids of their own, which make a run that a person approved start only once, also when a client sends its request again to an updated instance. The marks of used assertions (`auth.assertionGrants`) stay where they are for the same reason.
- **Tasks:** let them end first. After the update `tasks/get`, `tasks/result` and `tasks/cancel` answer for them as for an unknown task.
- **Names:** give all instances of a server the same `info.name`, with no pod name or colour in it, and replace them at once. An approval revoked, or a value forgotten, at an instance of one version can still count at those of the other. Servers of one name still share everything above; all projects that `frontmcp create` made before 2.0 have the same name, `Demo 🚀`, until you change it. After a change of `info.name` a server does not find what it kept under the old name.
- **The keys of 1.x stay in the store.** Once all servers are updated, you can delete those that start with `mcp:cred:` or `authproviders:` and have no hash after it. Keep those of `remember:`, `mcp:secret:` and `approval:`, which are still read. Name the new keys in Redis ACL rules and scripts.

`ApprovalStorageStore`, `SessionCredentialVault`, `EncryptedStorageSecureStoreBackend`, `StorageConsentStore` and `createGuardManager()` keep their defaults of 1.x when you create them yourself. A store of your own beside a server's then finds nothing of it: give both the same prefix. An `ApprovalStorageStore` that an admin page writes approvals with needs the `namespace` of the server's plugin, for example.

**Before:**

```typescript
// two servers on one Redis, both with default settings
info: { name: 'desk', version: '1.0.0' },
plugins: [RememberPlugin.init({ type: 'global-store' })],
// keys: remember:v2:user:<user>:<key>
```

**After:**

```typescript
info: { name: 'desk', version: '1.0.0' },
plugins: [RememberPlugin.init({ type: 'global-store' })],
// keys: remember:<hash>:v2:user:<user>:<key>; the key of 1.x is read while this one has no value
// or, on one server of the store, the keys of 1.x:
plugins: [RememberPlugin.init({ type: 'global-store', keyPrefix: 'remember:' })],
```

**Automatic fix:** no

## BC2-378: What the server reads for itself has a time limit until the answer is read

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

What the server reads from another address for itself has a time limit, which holds until the answer is read. Most of these answers have a limit for their size too:

- **The instructions of a skill** (`instructions: { url }`): 30 seconds and 16 MiB.
- **A package** (`App.esm()`, `Tool.esm()`): 15 seconds for its list of versions, and 30 seconds for its code. Each answer can have 64 MiB.
- **A provider that users sign in with** (`auth.provider`, `auth.providers`): 30 seconds for a token or a user, and 10 seconds for its metadata or the registration of a client. Each answer can have 1 MiB.
- **A remote app with a client of its own** (`remoteAuth: { mode: 'oauth', clientId, clientSecret }`): 30 seconds for the token and for each metadata document, and 60 seconds for all metadata documents together. Each answer can have 16 MiB.
- **The clients of a grant** (`requestWag()`, `redeemWag()`, `requestIdJag()`, `redeemIdJag()`, and a remote app with `remoteAuth: { mode: 'wag' }`): 30 seconds and 16 MiB for each token. Such a remote app has 60 seconds for all its metadata documents together.

A request that goes over a limit is ended, and what needs its answer fails. These limits have no option.

To change: let the address answer within its limit. Instructions that need longer can be a file of the project, or the skill's class can read them itself in `loadInstructions()`.

**Before:**

```typescript
// 1.x
@Skill({
  name: 'review',
  description: 'Review a change',
  // The address needs longer than 30 seconds, or answers with more than 16 MiB
  instructions: { url: 'https://docs.example.com/review.md' },
})
class ReviewSkill extends SkillContext {}
```

**After:**

```typescript
// 2.0
@Skill({
  name: 'review',
  description: 'Review a change',
  instructions: { file: './review.md' },
})
class ReviewSkill extends SkillContext {}
```

**Automatic fix:** no

## BC2-379: A stored provider token without an expiry is kept for 30 days

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

A token of a provider that users sign in with (`auth.provider`, `auth.providers`) and that has no expiry, with a refresh token or without one, is kept for 30 days after it was last stored. The 30 days start again each time the client refreshes its access token, so a user keeps the provider for as long as the sign-in lasts. 1.15.14 has the same rule (BC-111).

The same holds for `StorageOrchestratedTokenStore` and `InMemoryOrchestratedTokenStore` when you create one yourself without `defaultTtlMs`.

To change: nothing for the sign-in of a server. For a store of your own that keeps such tokens for longer, set `defaultTtlMs`.

**Before:**

```typescript
const tokens = new StorageOrchestratedTokenStore(storage, { encryptionKey });
```

**After:**

```typescript
const DAY_MS = 24 * 60 * 60 * 1000;
const tokens = new StorageOrchestratedTokenStore(storage, { encryptionKey, defaultTtlMs: 90 * DAY_MS });
```

**Automatic fix:** no

## BC2-380: @frontmcp/adapters is deprecated

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

The two parts of `@frontmcp/adapters` are packages of their own: `@frontmcp/adapter-openapi` has what `@frontmcp/adapters` and `@frontmcp/adapters/openapi` export, and `@frontmcp/skill-bundles` has what `@frontmcp/adapters/skills` exports. `@frontmcp/adapters` still works in 2.0. It installs both and re-exports them, with the same classes and DI tokens, so a project can use both names. An editor marks `OpenapiAdapter` and the documented names of `/skills` as deprecated when they come from it. In 1.x `@frontmcp/plugin-skilled-openapi` installed `@frontmcp/adapters` along with it, and in 2.0 it installs the two new packages instead: a project that imports `@frontmcp/adapters` without a line for it in its own `package.json` no longer finds it.

Install the package you use and change the import. The names stay the same.

**Before:**

```typescript
import { OpenapiAdapter } from '@frontmcp/adapters';
import { Hs256AuditSigner } from '@frontmcp/adapters/skills';
```

**After:**

```typescript
import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { Hs256AuditSigner } from '@frontmcp/skill-bundles';
```

**Automatic fix:** no

## BC2-381: CodeCall lists its skill tools only on a server with skills

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

`codecall.searchSkills` and `codecall.searchKnowledge` search the skills of a server. In 1.x (there `codecall:searchSkills` and `codecall:searchKnowledge`) and in a release candidate of 2.0, CodeCall lists both on every server, and on one without skills each call answers `No executable skills found` or `No knowledge skills found`. In 2.0 a server without skills does not list them, in any `mode`, and a call by name gets `Tool "codecall.searchSkills" not found` (`TOOL_NOT_FOUND`). A model then reads about 850 tokens less on each turn.

A server serves skills when an app, a plugin or the server declares one, when a plugin registers them while it runs (`@Plugin({ dynamicSkills: true })`, such as Skilled OpenAPI), or when `skillsConfig.externalProvider` is read-only. It is the rule for `skills/search`. Nothing changes there: both tools are listed from the start.

To change: nothing for a server with skills. On one without, remove the two names from prompts, client configuration and tests that expect them.

**Before:**

```typescript
await client.listTools();
// a server without skills: codecall:search, codecall:searchSkills, codecall:searchKnowledge, codecall:describe, ...
```

**After:**

```typescript
await client.listTools();
// a server without skills: codecall.search, codecall.describe, ...
```

**Automatic fix:** no

## BC2-382: A provider sends people back to the server's public address

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In remote mode, and in local mode with `auth.providers`, FrontMCP tells the provider where to send people back to after the sign-in. In 1.x that address starts with `local.issuer`, else `http://<FRONTMCP_PUBLIC_HOST or localhost>:<port>`. It ignores `FRONTMCP_PUBLIC_URL`, and has the entry path in it (`http: { entryPath: '/mcp' }`), where the server answers 404. In 2.0 `FRONTMCP_PUBLIC_URL` counts after `local.issuer`, as it does for the issuer, and the entry path is not in the address: `<public address>/oauth/provider/<id>/callback`. The path of an app with its own sign-in stays in it. In production a server warns at startup when neither `FRONTMCP_PUBLIC_URL` nor `local.issuer` is set. On Vercel, a production deployment that names no address uses `https://<VERCEL_PROJECT_PRODUCTION_URL>`, and says so in the log. That address changes when the project gets a shorter custom domain: set `FRONTMCP_PUBLIC_URL` to keep one.

To change: set `FRONTMCP_PUBLIC_URL` to the server's public address. Allow the new address at the provider beside the old one, then update all instances of the server, then remove the old address and a proxy rule that rewrites `/mcp/oauth/...` to `/oauth/...`. In this order the provider accepts the old and the new version. A sign-in under way during the update may have to be started again. A server that names its address with `local.issuer` and has no entry path in it keeps its address.

With `providerConfig.dcrEnabled` the server registers itself again with the new address, so it gets a new client at the provider. The provider no longer renews refresh tokens of the old client, and people sign in at the provider again.

The links to the page where a user connects an account (`/oauth/connect`), and the form of that page, follow the same rule. On a server with an entry path they led to `/mcp/oauth/connect`, which answers 404.

**Before:**

```typescript
// 1.x, FRONTMCP_PUBLIC_URL=https://desk.example.com: the provider gets http://localhost:3000/mcp/oauth/provider/idp/callback
auth: { mode: 'remote', provider: 'https://login.example.com', clientId: 'desk', providerConfig: { id: 'idp' } }
```

**After:**

```typescript
// 2.0, FRONTMCP_PUBLIC_URL=https://desk.example.com: the provider gets https://desk.example.com/oauth/provider/idp/callback
auth: { mode: 'remote', provider: 'https://login.example.com', clientId: 'desk', providerConfig: { id: 'idp' } }
```

**Automatic fix:** no

## BC2-383: The page of a React widget is minified, and `ui.fileBundleOptions` works

**Package:** `@frontmcp/uipack, @frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the page of a `{ file }` `.tsx` / `.jsx` widget has the code of the widget and its packages as esbuild writes it without `minify`, except on a Cloudflare Worker, and `ui.fileBundleOptions` has no effect. In 2.0 the page is minified by default everywhere. With React in the page (`resourceMode: 'inline'`, and Claude) it is about a third of the size.

`ui.fileBundleOptions` now does what it says: `minify` (default `true`), `sourceMaps` (default `false`; the map is in the page and holds the widget's source code) and `target` (default `'es2020'`). Its fields `treeShake`, `jsxFactory`, `jsxFragment` and `jsxImportSource` are removed, since they had no effect: the build always leaves out unused code and uses the automatic JSX runtime of React.

To change: remove the four fields. A widget or a test that reads the name of a function or class at run time (`Component.name`) gets a short name: write the name as a string, or set `fileBundleOptions: { minify: false }`.

**Before:**

```typescript
// 1.x: the option has no effect, and the page is not minified
ui: { template: { file: widgetPath }, fileBundleOptions: { minify: true, treeShake: true } }
```

**After:**

```typescript
// 2.0: minified by default; a page to debug asks for it
ui: { template: { file: widgetPath }, fileBundleOptions: { minify: false, sourceMaps: true } }
```

**Automatic fix:** no

## BC2-384: Widgets show in ChatGPT, Claude and other MCP Apps hosts by default

**Package:** `@frontmcp/sdk, @frontmcp/uipack, @frontmcp/ui` | **Category:** change | **Severity:** medium

In 1.x the default `servingMode: 'auto'` renders the page of a widget for each call, into the result's `_meta['ui/html']`. MCP Apps hosts, ChatGPT and Claude among them, load a widget from its `ui://` resource instead, which then holds a placeholder that shows the result as JSON. In 2.0 `'auto'` is `'static'` for a `{ file }`, HTML or Markdown template: the resource is the widget, and a result brings no page. For a template that needs a call's data (a function, MDX, a component rendered on the server, `hydrate`) it is `'inline'` for every client, and the resource is a page that shows the page each result brings.

The page of a `{ file }` React widget has React in it for every client (`resourceMode: 'inline'`); in 1.x only for Claude, and others loaded it from `https://esm.sh`. With `resourceMode: 'cdn'` the resource declares that host in `_meta.ui.csp.resourceDomains`.

With the defaults, each `{ file }` React widget is built when the server starts, about 30 ms per widget on Node, and a call no longer waits for it; on a serverless platform each cold start takes that much longer. `frontmcp build --target cloudflare` still builds the widgets into the Worker.

A page that is built at startup holds no call's data. A script in an HTML template that reads `window.__mcpToolOutput` or `window.__mcpToolInput` while the page loads worked in 1.x for a client that shows the page from `_meta['ui/html']`; it now gets `null`, and the widget can stay empty.

In ChatGPT the widget uses the MCP Apps bridge, and `window.openai` only when ChatGPT doesn't answer the bridge's handshake or doesn't know it. A widget also calls tools through `window.openai` when the handshake offers no tool calls. A widget reports its height to the host without any sizing option; in 1.x only with one. `ui.displayMode` is also sent on the resource, as `_meta.ui.preferredDisplayMode` and `_meta['openai/ui']`, and `ui.invocationStatus` reaches ChatGPT as `_meta['openai/toolInvocation/…']`. `tools/list` sends `_meta['frontmcp/cdn']` only for a tool with `resourceMode: 'cdn'`. `renderToolTemplate()` has no `platformType` option any more.

Two tools of one name in two apps each have their own page and their own `ui.csp`. Each page is read by the full name `tools/list` gives (`ui://widget/sales.report.html`), and `ui://widget/report.html` names neither.

To change: remove `servingMode: 'static'` and `resourceMode: 'inline'`, or keep them. A client of your own that reads the page of a `{ file }`, HTML or Markdown template from `_meta['ui/html']` reads it from the `ui://` resource and hands the page each result, as an MCP Apps host does (`ui/notifications/tool-result`, after it answered `ui/initialize`), or the tool sets `servingMode: 'inline'`. A script that reads `window.__mcpToolOutput` takes the data from `window.FrontMcpBridge.onToolResult((output) => …)`, or stays as it is when its tool sets `servingMode: 'inline'`. A widget that must not report its height, or whose height is a share of its frame (`80vh`) and so gets smaller with each report, sets `autoResize: false`. A project without `@frontmcp/ui` or `esbuild`, or without the widget's file, learns at startup that its widget can't be built, no longer at the first call.

**Before:**

```typescript
// 1.x: an MCP Apps host shows the widget only with these two
@Tool({ name: 'seats', ui: { template: { file: widgetPath }, servingMode: 'static', resourceMode: 'inline' } })
```

**After:**

```typescript
// 2.0: the defaults
@Tool({ name: 'seats', ui: { template: { file: widgetPath } } })
```

**Automatic fix:** no

## BC2-385: A tool with a widget keeps the text it returns

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x a tool with a `ui` that returns a whole result (`content` and `structuredContent`) has its `content` replaced by the result as JSON text, and a template rendered for each call gets the whole result as its `output`. In 2.0 the client gets the `content` as the tool returned it, as it does from a tool without a `ui`, and the template's `output` is the `structuredContent`.

To change: in a template that reads `output.structuredContent`, read `output`. A client that parsed the text as JSON reads `structuredContent`.

**Before:**

```typescript
// 1.x: with a `ui`, `content` is replaced: { "content": [...], "structuredContent": { "free": 2 } } as JSON text
return { content: [{ type: 'text', text: 'Two seats are free.' }], structuredContent: { free: 2 } };
```

**After:**

```typescript
// 2.0: the client gets both as returned, and the widget gets { free: 2 }
return { content: [{ type: 'text', text: 'Two seats are free.' }], structuredContent: { free: 2 } };
```

**Automatic fix:** no

## BC2-386: A task answer under 2026-07-28 has the fields of the task at its top level

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

The tasks extension (SEP-2663) defines `CreateTaskResult` as `Result & Task`: `taskId`, `status`, `createdAt`, `lastUpdatedAt`, `ttlMs` and `pollIntervalMs` stand beside `resultType`. 1.x and the release candidates of 2.0 put them in a `task` field, which the official clients refuse. 2.0 sends them flat. Protocol 2025-11-25 keeps its `task` field.

More of the extension follows the SEP. A `failed` task always has an `error`. `tasks/update` acknowledges an answer to something the task does not ask, and changes nothing; before, it was refused with `is not awaiting input` (`-32602`). `subscriptions/listen` with `taskIds` from a client that did not declare the extension is refused with `-32021`. `server/discover` lists the extension only on a server that keeps tasks. While a task works, `statusMessage` tells the latest `this.progress()` of its tool, such as `5 of 30: reading page 5`.

To change: in a client of your own, read `result.taskId` instead of `result.task.taskId`. FrontMCP's clients (`McpStatelessClient`, remote apps) read both forms since 2.0, and an older one cannot read a task of a 2.0 server: update the clients first.

**Before:**

```typescript
const { result } = await callTool('report'); // JSON-RPC, protocol 2026-07-28
result.resultType; // 'task'
result.task.taskId;
```

**After:**

```typescript
const { result } = await callTool('report'); // JSON-RPC, protocol 2026-07-28
result.resultType; // 'task'
result.taskId;
```

**Automatic fix:** no

## BC2-387: Without sign-in, a tool with optional task support runs within the call

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A caller without sign-in can own no task. In 1.x and the release candidates of 2.0, a 2026-07-28 client that declares the tasks extension, as the official ones do, is then refused every tool with `execution: { taskSupport: 'optional' }`. In 2.0 the tool runs within the call, as for a client without the extension. A tool with `taskSupport: 'required'` is refused as before.

On protocol 2025-11-25 a call that asks for a task (`params.task`) and is refused gets the reason as the message of its `-32602` error, with the error's code in `data`. Before, the message was `Invalid task creation result`. For a caller without a session or sign-in it is now `Tasks require an authenticated caller or a session: ...`.

To change: nothing, unless a test expects the refusal. Where such a tool must not hold a request open for long, set `taskSupport: 'required'`, or a `timeout`.

**Before:**

```typescript
// a public server, a client that declares io.modelcontextprotocol/tasks
@Tool({ name: 'report', execution: { taskSupport: 'optional' } })
// tools/call: -32602 Tasks require an authenticated caller under protocol 2026-07-28: ...
```

**After:**

```typescript
// a public server, a client that declares io.modelcontextprotocol/tasks
@Tool({ name: 'report', execution: { taskSupport: 'optional' } })
// tools/call: the result of the tool, resultType 'complete'
```

**Automatic fix:** no

## BC2-388: Work whose server stopped ends for whoever reads it

**Package:** `@frontmcp/sdk`, `@frontmcp/storage-sqlite` | **Category:** change | **Severity:** medium

A background task in the server's process now says every 10 seconds that its process lives. Once that stops, whoever reads the task ends it as `failed`, about 90 seconds after it stopped. Before, it stayed `working` until its time to live was over, an hour by default. The task is not run again, and one that waits for input is not lost. A tool that computes for more than a minute without waiting for anything gives no sign of life, so another instance can take its task for lost: run such work with `this.offload()`.

A job or workflow run whose runner is gone ends `interrupted`, with the job's `cleanup`, for whoever reads it (`get_job_status`, `get_workflow_status`, `job://runs/{runId}`) on every store. Before, only a starting server looked for such jobs, and a workflow run stayed `running`. A runner counts as gone 30 seconds after its last heartbeat, also on the host it ran on: before, a missing process id was enough there, which ended the runs of a live machine with the same host name. So a server that restarts at once settles the runs it left behind about 30 seconds later, no longer as it starts. For a detached runner that the running server started itself, the end of its process is still enough.

On a serverless platform, background tasks, jobs and workflows are handed to `waitUntil`, and go on there after the answer. On Vercel, FrontMCP finds it itself, also in the function that `frontmcp build --target vercel` writes. On another platform, the handler of `createFetchHandler()` needs one. The function that `--target lambda` writes has none: such work can stop there once the call is answered, as in 1.x. To change: on Vercel nothing; on another platform, pass it as the second argument of the handler, `handle(request, { waitUntil })`; in a function of `--target lambda`, let the work end within the call (jobs and workflows with `background: false`, tools without `taskSupport`); and give a test that waits for `interrupted` after a crash more than 30 seconds.

**Before:**

```typescript
// kill -9 of the instance that runs them, read on another one
await getTask(taskId); // working, until its time to live is over
await getJobStatus(runId); // running, until a server starts
```

**After:**

```typescript
// kill -9 of the instance that runs them, read on another one
await getTask(taskId); // failed: The server that ran the task stopped before it finished. The task is not run again.
await getJobStatus(runId); // interrupted: its runner is gone
```

**Automatic fix:** no

## BC2-390: A client assertion names the issuer of this server

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Category:** change | **Severity:** medium

A `private_key_jwt` client signs a client assertion (RFC 7523) for each request to `/oauth/token`. In 1.x its `aud` may be the token endpoint or the issuer. RFC 10070 asks for the issuer alone, and so does 2.0: `aud` is the `issuer` of `/.well-known/oauth-authorization-server`, character for character, as text or as a list with this one value. A header `typ`, where the client sets one, is `JWT` or `client-authentication+jwt`. This counts for every grant, and for CIMD clients and `dcr.clients` alike. Any other assertion answers `invalid_client`, and the server log says when it names the token endpoint.

ChatGPT and Claude go on working. ChatGPT signs for the token endpoint, as its documentation says; the documentation of Claude does not name an audience. `auth.clientAssertions.tokenEndpointAudienceClients` lists the clients that may name the token endpoint, as the metadata publishes it and as the only value, and has both by default (`TOKEN_ENDPOINT_AUDIENCE_CLIENTS`).

To change: let a client of your own sign for `issuer` from the metadata. The `PrivateKeyJwtProvider` of the MCP SDK does. For a client you cannot change yet, add its client id to the list: `tokenEndpointAudienceClients: [...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, 'my-client']`. An entry that ends in `/` stands for every client known by a URL below it. `[]` holds every client to the issuer. Client secrets and public clients are not affected.

**Before:**

```typescript
// 1.x: the aud of a client assertion is the token endpoint or the issuer
new SignJWT({ jti }).setIssuer(clientId).setSubject(clientId).setAudience(metadata.token_endpoint);
```

**After:**

```typescript
// 2.0: the issuer, as /.well-known/oauth-authorization-server writes it
new SignJWT({ jti }).setIssuer(clientId).setSubject(clientId).setAudience(metadata.issuer);
```

**Automatic fix:** no

## BC2-391: A token request authenticates its client in one way

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Category:** change | **Severity:** low

A client authenticates at `/oauth/token` with HTTP Basic, with `client_secret` in the body, or with a client assertion. RFC 6749 allows one of them in a request. In 1.x only the `client_credentials` grant asks for that; in 2.0 every grant does, and a request with two answers `400 invalid_request`. A `client_id` in the body may stay beside the others, and must name the same client: another one than in the Basic header answers `400 invalid_request`, another one than the `sub` of the assertion `invalid_client`. A parameter without a value counts as left out.

HTTP Basic credentials work form-encoded, as RFC 6749 writes them, and as they are, as many clients send them. In 1.x only the second works for a secret with a character such as `%` or `+`.

To change: remove one of the two from a client that sends both. A reverse proxy that protects the server with HTTP Basic of its own must not pass its `Authorization` header on to `/oauth/token`.

**Before:**

```typescript
// 1.x: a code exchange or refresh may carry both
fetch(tokenEndpoint, {
  method: 'POST',
  headers: { authorization: `Basic ${btoa(`${id}:${secret}`)}` },
  body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token, client_id: id, client_secret: secret }),
});
```

**After:**

```typescript
// 2.0: the header or the body
fetch(tokenEndpoint, {
  method: 'POST',
  headers: { authorization: `Basic ${btoa(`${id}:${secret}`)}` },
  body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token }),
});
```

**Automatic fix:** no

## BC2-392: A machine token ends when its client changes

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Category:** change | **Severity:** low

For a server with `auth.clientCredentials: true`. Each request with a token of the `client_credentials` grant checks the `dcr.clients` entry of its client. The token answers 401 once the entry is gone, does not list the grant, may not have a scope of the token, or authenticates with a key instead of a secret, or the other way round. The work the client started ends too: webhook subscriptions, job and workflow runs that did not start yet, tasks that wait for an answer, and open streams. Another secret or key does not end a token. The token says in its new claim `client_auth` what the client authenticated with (`secret` or `key`). One of a version before 2.0 does not have it and answers 401, and work such a client started before the update has ended. One case is different: job and workflow runs that wait in a store, on a server with `authorities.claimsMapping.userId` or a `claimsResolver` that gives a client another user id than `client:<id>`. They do not say that a client owns them, so let them end before the update, or remove them. The client asks for a new token, as after an expiry, and subscribes again. To change: nothing for a client that asks for a new token on 401, as the MCP SDK does. Let such a client of your own do so, and start its subscriptions again after the update.

**Before:**

```typescript
// 1.x: a token of this client counts until it expires, whatever the entry says after a restart
auth: {
  mode: 'local',
  clientCredentials: true,
  dcr: { clients: [{ clientId: 'reporting-agent', scope: 'reports:read reports:write', ...credentials }] },
}
```

**After:**

```typescript
// 2.0: this change ends the tokens that have reports:write
auth: {
  mode: 'local',
  clientCredentials: true,
  dcr: { clients: [{ clientId: 'reporting-agent', scope: 'reports:read', ...credentials }] },
}
```

**Automatic fix:** no

## BC2-393: A token request asks for this server and for scopes only

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Category:** change | **Severity:** low

`resource` (RFC 8707) names the server a token is for. In 1.x a code exchange and a refresh ignore it, and the answer is a token for this server whatever it says. In 2.0 each `resource` of a token request must be this server, as `/oauth/authorize` asks already, for every grant: another one, or one with a fragment, answers `400 invalid_target`. A request may name this server several times, or leave `resource` out.

FrontMCP knows no `authorization_details` (RFC 9396). In 1.x they are ignored; in 2.0 a token request that has any answers `400 invalid_authorization_details`, so that no client takes the token for more or less than it is. An empty list counts as none.

To change: send the `resource` of `/.well-known/oauth-protected-resource`, or none, and no `authorization_details`.

**Before:**

```typescript
// 1.x: a code exchange or refresh ignores both parameters
{ grant_type: 'refresh_token', refresh_token, resource: 'https://other.example.com', authorization_details: '[{"type":"report"}]' }
```

**After:**

```typescript
// 2.0: this server, once or several times, or no resource
{ grant_type: 'refresh_token', refresh_token, resource: 'https://desk.example.com' }
```

**Automatic fix:** no

## BC2-394: An `id-jag` entry that lists `tenants` needs `auth.tenant`

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

For a server that a release candidate of 2.0 runs with an `id-jag` entry in `auth.assertionGrants`; 1.x has no such grant. An entry that lists `tenants`, one or several, needs `auth.tenant`, which reads the tenant of a caller, as an entry with `tenant` or `audTenants` does. Without it the server does not start, and an entry that `resolveIssuer` answers is refused, with a line in the log that names the setting. This is so also where only the rules read the tenant, through `authorities.claimsMapping.tenantId`: name the same claim in `auth.tenant`. With `auth.tenant`, the tenant is part of who a caller is: what the people of such an entry kept before (connected accounts, memory, webhook subscriptions) belongs to a caller without a tenant and is not found again. `auth.tenant` counts for every caller, so a server that also serves people without a tenant sets `auth.tenantRequired: false`. A function `auth.tenant` answers a tenant of its own for each tenant of the provider, since a subject is unique only within one. Two values of `audTenants` that name one tenant need `auth.assertionGrants.resolvePerson`, which says who a person is: it gets the ID-JAG's `aud_tenant` as `audTenant`, and an answer of `undefined` is refused there. Its `subject` names a person together with `issuer` and `tenant`, so store the links of your users with all three.

**Before:**

```typescript
// 2.0 release candidate
auth: {
  mode: 'local',
  assertionGrants: { issuers: [{ ...provider, tenants: ['acme', 'globex'] }] },
}
```

**After:**

```typescript
// 2.0: `auth.tenant` names the claim that the tenant of a caller is read from
auth: {
  mode: 'local',
  tenant: 'tenant',
  assertionGrants: { issuers: [{ ...provider, tenants: ['acme', 'globex'] }] },
}
```

**Automatic fix:** no

## BC2-395: Each claim of an ID-JAG has a type and a size, and the token says how a person signed in and who acts for them

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

For a server that a release candidate of 2.0 runs with an `id-jag` entry in `auth.assertionGrants`; 1.x has no such grant. The token of an ID-JAG now has its `acr`, `amr` and `auth_time`, so rules can ask how the provider signed the person in, and its `act`, who acts for them. The provider writes them: a rule that asks for one asks for the provider too, in `claims.id_jag.iss`. For a user that `resolvePerson` names, `acr`, `amr` and `auth_time` are left out unless it answers `keepSignIn: true`. Rules see the current actor only. Each claim that reaches the token or `resolvePerson` has a type and a size: `sub` and `aud_sub` 255 characters, `email` 320, `name` and `acr` 256, `scope` 4096, `amr` a list of at most 16 texts of 128, `auth_time` a number of seconds that is not in the future, `act` at most 4 nested actors with a `sub`, none of them of this server's own issuer. A claim of another type or size, `null` included, answers `invalid_grant`, with `invalid_claim` and its name in the log. So does a non-empty `authorization_details`, which this server cannot grant. The keys at an entry's `jwksUri` are fetched as those `discovery` finds: from a public address, or a loopback host over http, without a redirect, in 5 seconds and 64 KiB at most. For a provider at a private address, set `jwks`. Do so too on a server whose `fetch` goes through a proxy (`NODE_USE_ENV_PROXY`, or an undici dispatcher of its own): the address of the provider cannot be checked there, so its keys are not fetched and each ID-JAG is refused. The server does not start when `authorities.claimsMapping` reads `roles`, `permissions`, `userId` or `tenantId` from `act`, `acr`, `amr` or `auth_time`, or when `auth.tenant` or `assertionGrants.tenantClaim` names one of them. New: the answer of the token endpoint names this server in `resource`; `resolvePerson` gets `audSub`, and `samlSubject` for an entry with `samlIssuer`.

**Before:**

```typescript
// 2.0 release candidate: `mfa` was no claim of the token, whatever the ID-JAG said
authorities: {
  attributes: {
    conditions: [{ path: 'claims.amr', op: 'contains', value: 'mfa' }];
  }
}
```

**After:**

```typescript
// 2.0: `amr` is in the token; what `mfa` means is for the provider to say, so name it too
authorities: {
  attributes: {
    conditions: [
      { path: 'claims.id_jag.iss', op: 'eq', value: 'https://acme.okta.example' },
      { path: 'claims.amr', op: 'contains', value: 'mfa' },
    ],
  },
}
```

**Automatic fix:** no

## BC2-396: A machine that requests more scopes than it may have gets those it may have

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

For a server with `auth.clientCredentials: true`. In 1.x a `client_credentials` request with one scope the client may not have answers `400 invalid_scope`. The official MCP clients request every scope the server publishes, so a client that may have only some of them could not sign in. In 2.0 the token has the requested scopes that the client may have, and `scope` in the answer names them, as RFC 6749 asks. A request with none of them still answers `400 invalid_scope`. No client gets more than before. To change: nothing for the server. A client of your own that needs all scopes it requests compares `scope` in the answer with them.

**Before:**

```typescript
// 1.x: scope=reports:read admin, for a client that may have reports:read
// 400 { error: 'invalid_scope' }
```

**After:**

```typescript
// 2.0: the answer says what was granted
// 200 { access_token, token_type: 'Bearer', expires_in: 3600, scope: 'reports:read' }
```

**Automatic fix:** no

## BC2-397: A remote app's `oauth` sign-in takes the metadata of exactly its issuer, and a method that server lists

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

For a remote app with `remoteAuth: { mode: 'oauth' }`, FrontMCP reads the metadata of an authorization server: the one `issuer` names, else the one the remote's metadata names, else the remote's origin. In 1.x a trailing slash more or less made no difference, and for an issuer with a path, metadata at the root of its origin was read too. In 2.0 the `issuer` in the metadata must be exactly that text, as RFC 8414 asks, and an issuer with a path is looked up with its path only. Without such metadata no token is asked for, and the app fails with `RemoteAuthError`: `no token endpoint found for ...`. A secret goes only to a server whose metadata lists `client_secret_basic` or `client_secret_post`, or lists no methods. In 1.x it was sent with HTTP Basic to a server that lists neither; in 2.0 the app fails with `RemoteAuthError` before anything is sent. To change: write `issuer` as the `issuer` of the server's metadata, or set `tokenUrl`, which needs no metadata. For a server that takes keys only, use `clientKey` or `signClientAssertion` instead of `clientSecret`.

**Before:**

```typescript
// 1.x: metadata that says https://auth.example.com/ (with a slash) is used too
remoteAuth: { mode: 'oauth', clientId, clientSecret, issuer: 'https://auth.example.com' }
```

**After:**

```typescript
// 2.0: the issuer as the server's own metadata writes it
remoteAuth: { mode: 'oauth', clientId, clientSecret, issuer: 'https://auth.example.com/' }
```

**Automatic fix:** no

## BC2-398: A remote app with `remoteAuth` mode `oauth` declares the client credentials extension

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the client of a remote app declares no capabilities. In 2.0 the client of a remote app with `remoteAuth: { mode: 'oauth' }` and a `clientId` declares the extension `io.modelcontextprotocol/oauth-client-credentials` in `capabilities.extensions`, in `initialize` and in the `_meta` of each request on MCP 2026-07-28. With `mode: 'enterprise'` it declares `io.modelcontextprotocol/enterprise-managed-authorization`. The client of any other remote app still declares nothing.

To change: nothing for a remote that ignores extensions it does not know, as MCP asks. Update a remote, or a test of one, that compares the client's capabilities with an empty object.

**Before:**

```typescript
// 1.x: what the remote reads in initialize
{
  capabilities: {
  }
}
```

**After:**

```typescript
// 2.0: with remoteAuth: { mode: 'oauth', clientId, … }
{ capabilities: { extensions: { 'io.modelcontextprotocol/oauth-client-credentials': {} } } }
```

**Automatic fix:** no

## BC2-399: A server of several instances needs a shared token storage for clients that sign assertions

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Category:** change | **Severity:** medium

For a server with a `private_key_jwt` entry in `dcr.clients`, and `auth.clientCredentials: true` or `auth.assertionGrants`. Such a client gets one token for each client assertion, so all instances have to see which ones were used. The server does not start when each instance would record that itself: in a `serverless` or `distributed` deployment without a persistent `auth.tokenStorage`, or on a storage without a conditional write (Cloudflare KV). This is the rule that `auth.assertionGrants` has. In 1.x the server starts, and from 1.15.14 it says so in a warning (BC-177). A server of one instance may keep used assertions in memory. To change: set `auth.tokenStorage` to a storage that all instances share, such as Redis. To accept one use per instance, set `auth.clientAssertions.allowPerInstanceReplay: true`. `future.strictClientAssertionStorage` of 1.15.14 is not needed any more: remove it.

**Before:**

```typescript
// 1.x, serverless: each instance records used assertions in its own memory
auth: { mode: 'local', clientCredentials: true, dcr: { clients: [signingAgent] } },
```

**After:**

```typescript
auth: {
  mode: 'local',
  clientCredentials: true,
  dcr: { clients: [signingAgent] },
  tokenStorage: { redis: { host: 'redis.internal', port: 6379 } },
},
```

**Automatic fix:** no

## BC2-434: Shown HTML and Markdown keep no style elements, forms or frames

**Package:** `@frontmcp/ui` | **Category:** change | **Severity:** low

The HTML and Markdown renderers of `@frontmcp/ui/renderer`, and so `ContentView`, show a text inside its own box of the page. They leave out:

- `<style>`, `<link>`, `<iframe>`, `<object>` and `<embed>`, and the element `<form>`, whose content stays;
- the attributes `data-tool-call` and `data-tool-args`, which the widget bridge turns into a tool call on a click, and `for`, `form`, `formaction`, `popover`, `popovertarget`, `command` and `commandfor`, which act on another element of the page;
- in HTML, a `position` other than `static`, `relative` or `absolute` in a `style` attribute.

The box cuts off what an output draws outside it (`contain: paint`), and scrolls where its content is wider.

Text, tables, links, images, classes and the other styles of single elements are shown as before. A `<label>` belongs to the field inside it. A widget's own template keeps its forms and tool buttons.

The HTML renderer uses a DOMPurify instance of its own. Hooks and settings your app gives to its DOMPurify no longer reach it, and its own do not reach yours.

To change: style the output with `style` attributes, or in your app around it. Render a form, a frame or a tool button with a component of your own beside `ContentView`.

**Before:**

```typescript
htmlRenderer.render('<style>td { padding: 8px }</style><table>…</table>'); // the style applies to the whole page
```

**After:**

```typescript
htmlRenderer.render('<table><tr><td style="padding: 8px">…</td></tr></table>'); // the style of one element stays
```

**Automatic fix:** no

## BC2-435: A widget keeps its saved state per server, and opens no links that can run code

**Package:** `@frontmcp/uipack`, `@frontmcp/ui`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

`setWidgetState()` of a widget saves the state in the browser's `localStorage`. The key now has the server's `info.name`, so two servers with a tool of one name no longer read each other's state. What a widget saved with 1.x is not read: it starts once without saved state.

`openLink()` refuses `javascript:`, `vbscript:`, `data:`, `blob:` and `file:` URLs with an error. All other links open as before, `mailto:`, `tel:` and links into other apps among them.

To change: serve a file that a widget opens from an `https:` URL. Read the state with `getWidgetState()`, not from `localStorage`. Keep `info.name` as it is, since a new name starts with no saved state.

**Before:**

```typescript
await window.FrontMcpBridge.openLink('data:text/csv,a;b'); // handed to the host
localStorage.getItem('frontmcp:widget:search'); // the state of the tool "search" of any server
```

**After:**

```typescript
await window.FrontMcpBridge.openLink('data:text/csv,a;b'); // rejects: openLink refuses javascript:, vbscript:, data:, blob: and file: URLs
localStorage.getItem('frontmcp:widget@billing:search'); // the state of the tool "search" of the server "billing"
```

**Automatic fix:** no

## BC2-436: The `html` tag writes a `javascript:` URL as `#`

**Package:** `@frontmcp/uipack` | **Category:** change | **Severity:** low

A value that fills a URL attribute (`href`, `src`, `action` and the like) in the `` html`…` `` tag of a widget template, or in `ctx.helpers.html`, is written as `#` when it is a `javascript:` or `vbscript:` URL. An attribute with several parts is checked as a whole, up to its closing quote, and tabs and line breaks between the parts don't matter: `` html`<a href="${a}${b}">` `` writes `#` when `a` and `b` together make such a URL. Before, it was escaped and kept, so a click ran it in the page of the widget. Other URLs stay as they are, and so does one that the literal part of the template begins with `javascript:`.

To change: write such code into the literal part of the template, or wrap a value you wrote yourself in `trustedHtml()`.

**Before:**

```typescript
html`<a href="${'javascript:print()'}">Print</a>`; // <a href="javascript:print()">Print</a>
```

**After:**

```typescript
html`<a href="${'javascript:print()'}">Print</a>`; // <a href="#">Print</a>
html`<button onclick="print()">Print</button>`; // as written
```

**Automatic fix:** no

## BC2-437: `mset()` of a Redis store fails when Redis refuses a write

**Package:** `@frontmcp/utils` | **Category:** change | **Severity:** low

`mset()` of the Redis store rejects with the first error that Redis answers. Before, it resolved, and the value was missing later. The other entries of the call may be stored: it is not a transaction.

An error of a Redis command has the reason, with ioredis also the command's name (`error.command.name`), and no longer its arguments (`error.command.args`, or a part of the message), on clients FrontMCP opens and on your own client where FrontMCP sends the command.

The queue that carries messages between the servers of an Upstash store is deleted 24 hours after its last message. Before, a queue that nobody read stayed for good.

To change: handle the error where a failed write must not fail the caller. Log the key where you call the store, not from `error.command.args`.

**Before:**

```typescript
await storage.mset(entries); // resolves, although Redis refused a value (out of memory, read-only replica)
```

**After:**

```typescript
await storage.mset(entries); // rejects with the reason of Redis
```

**Automatic fix:** no

## BC2-438: `this.orchestration`, `this.secureStore` and `this.credentials` are typed

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The published types of `@frontmcp/sdk` declare `this.orchestration`, `this.secureStore` and `this.credentials` in tools and other contexts. What they do at run time has not changed.

To change: remove a declaration of these names that you added to `ExecutionContextBase` yourself. With another type than the one of FrontMCP it fails with TS2717. Rename a member with one of these names in your own tool class: it fails with TS2415 or TS2416, unless its type fits. With `noImplicitOverride`, one whose type fits needs `override` (TS4114).

**Before:**

```typescript
const token = await this.orchestration.getToken('github'); // TS2339, although it runs
```

**After:**

```typescript
const token = await this.orchestration.getToken('github');
```

**Automatic fix:** no

## BC2-450: An approval request names the call's arguments, and an `alwaysPrompt` approval is for that call

**Package:** `@frontmcp/plugin-approval` | **Category:** change | **Severity:** low

**New fields:** a request to `webhook.url` and a poll of `recheck.url` carry `arguments`, the call's arguments as the client sent them, and `argumentsDigest`, the SHA-256 of their JSON with sorted keys. Arguments over 16 KiB are left out, and `argumentsOmitted` is `true`. `webhook.includeArguments: false` and `recheck.includeArguments: false` send the digest without the arguments, and `argumentsOmitted: true` too. Arguments nested too deeply have no digest: the request has `argumentsOmitted: true` alone, and none is sent for a tool with `alwaysPrompt: true`.

**Tools with `alwaysPrompt: true`:** an approval by webhook lets one call through, with the arguments the request named. A call with other arguments sends a request of its own, and polls `recheck.url` with a `requestId` of its own. An approval your server grants itself (`this.approval`) names no arguments and lets any one call through, as before. One kept by an earlier version does too, but only with `namespace: 'approval'`: without it, the server asks again (BC2-377). `this.approval.isApproved()` does not report an approval that is for one call's arguments. A denial refuses every call of the tool in the session while it lasts, as before.

**A limit on pending requests:** `webhook.maxPendingRequests` is `{ perUser: 50, withoutUser: 500 }` by default: requests that wait for a decision of one signed-in user, and of all callers without a user together. Past it a call is refused as pending without a request, and the server warns once a minute at most. A decision frees the place; without one, it is free after twice `challengeTtl` at most. A storage that cannot count, such as Cloudflare KV, sets no limit.

**A store of your own:** `getApprovals()` gets the digest as a fifth argument, and a grant may have `argumentsDigest`. A store that ignores both works as before.

1.15.14 does the same. To change: nothing. Let the approval system show `arguments` to the people who decide. If its schema refuses unknown fields, allow the new ones.

**Before:**

```typescript
// the request named the tool alone; the next call of the tool used the approval, whatever its arguments
@Tool({ name: 'send_money', approval: { required: true, alwaysPrompt: true } })
class SendMoneyTool extends ToolContext {}
```

**After:**

```typescript
// the request carries `arguments`; leave them out where the approval system must not see them
ApprovalPlugin.init({ mode: 'webhook', webhook: { url, secret, includeArguments: false } });
```

**Automatic fix:** no

## BC2-451: The dashboard page takes its token out of the address bar, and its cookie ends after 12 hours

**Package:** `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** low

Bookmark the link with the token yourself if you open the dashboard from it, and open that link again when the page answers `401`. The page also loads exact versions of React, React DOM, React Router and React Flow from `esm.sh`; set `cdn` to load others. Its answer is sent with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. 1.15.14 does the same.

**Before:**

```typescript
// https://example.com/dashboard?token=... stayed in the address bar and the history,
// and the cookie the page set was accepted for as long as the token was.
DashboardPlugin.init({ auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } });
```

**After:**

```typescript
// The address becomes https://example.com/dashboard once the page loads,
// and the cookie is accepted for 12 hours after the page was loaded.
DashboardPlugin.init({ auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } });
```

**Automatic fix:** no

## BC2-452: CodeCall budgets count anonymous callers without a session by their address

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

Calls without a sign-in and without a session, as every anonymous call of protocol 2026-07-28 is, shared one count of a budget, so one caller could use it up for the others. Each client address has a count of its own now. Calls whose address the server does not know still share one, and an anonymous caller with a session counts by its session, as before. 1.15.14 does the same.

To change: nothing, unless you chose a limit for all anonymous callers together: `throttle` limits the calls of a whole server. Behind a reverse proxy, set `FRONTMCP_TRUST_PROXY=true`, or every caller has the address of the proxy.

**Before:**

```typescript
// two anonymous callers without a session (protocol 2026-07-28), limit 100: 100 calls between them
CodeCallPlugin.init({ budgets: { limits: [{ name: 'calls', counts: 'toolCalls', limit: 100, windowSeconds: 3600 }] } });
```

**After:**

```typescript
// two anonymous callers without a session (protocol 2026-07-28), limit 100: 100 calls for each address
CodeCallPlugin.init({ budgets: { limits: [{ name: 'calls', counts: 'toolCalls', limit: 100, windowSeconds: 3600 }] } });
```

**Automatic fix:** no

## BC2-453: The formats for a model and inherited tools leave out tools for the app page only

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A tool whose `_meta.ui.visibility` leaves out `'model'` (`visibility: ['app']`) is one the MCP Apps page calls. CodeCall leaves it out since 2.0 (BC2-225). Two more places do now:

- **Formats for a model:** `connectOpenAI()`, `connectClaude()`, `connectLangChain()`, `connectVercelAI()` and `formatToolsForPlatform()` leave it out; the `raw` format keeps it. A client in process that renders pages declares the MCP Apps extension in its `capabilities`, also one named after OpenAI: without it, such a tool is not found.
- **Agents with `execution.inheritParentTools: true`** do not inherit it, neither for the model nor for `this.callTool()` of the agent's tools. An agent that has it in its own `tools` keeps it.

The page's own calls and `this.callTool()` outside an agent did not change. 1.15.14 does the same.

To change: a tool that the model uses too names both, `_meta: { ui: { visibility: ['model', 'app'] } }`. A tool for the page alone needs no change.

**Before:**

```typescript
// in the tools of connectOpenAI() and of an agent with inheritParentTools: true
@Tool({ name: 'confirm_order', inputSchema: {}, _meta: { ui: { visibility: ['app'] } } })
class ConfirmOrderTool extends ToolContext {}
```

**After:**

```typescript
// for the page and for the model
@Tool({ name: 'confirm_order', inputSchema: {}, _meta: { ui: { visibility: ['model', 'app'] } } })
class ConfirmOrderTool extends ToolContext {}
```

**Automatic fix:** no

## BC2-454: A remote tool is listed without a page that another app answers

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A host shows the results of a tool in the page that the tool names, and reads the page from your server. When a widget or a resource of your server, or another remote app, answers that address, the tool of the remote app is now listed without the address (`_meta.ui.resourceUri`, `ui/resourceUri` and `openai/outputTemplate`). Its results then show as text, not in a page that is not its own. Two apps at the same URL count as one server.

A `ui://widget/` address that no tool of your server has is now read from the remote app that lists it. Before, it answered `Resource not found`. 1.15.14 does the same.

To change: when the log says that a remote tool is listed without its page, give the page another address on one of the two servers, such as `ui://<server>/<page>`.

**Before:**

```typescript
// two remote apps both name ui://report/page: the tools of both are listed with it,
// and reading it answers the page of the first app
// two.report -> _meta.ui.resourceUri = 'ui://report/page'
App.remote('https://two.example.com/mcp', { name: 'two' });
```

**After:**

```typescript
// only the app that answers the address keeps it
// two.report -> no _meta.ui.resourceUri, and a warning in the log names the tool and the address
App.remote('https://two.example.com/mcp', { name: 'two' });
```

**Automatic fix:** no

## BC2-455: A client that resumes after an event the server does not have goes on listening

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

With `transport.eventStore`, a client of an older protocol version resumes its stream with `Last-Event-ID`. When the store does not have that event, as after a restart with events in memory, the server now opens the stream of the session, as it does without the header. Nothing is sent again. Before, it answered `400`, and some clients then stopped listening. An event of another session is still never replayed.

The event store in Redis keeps its events under the `keyPrefix` of its `redis` option, followed by `events:`. Before, the option had no effect. With the default `mcp:` the keys are the same as before. With a prefix of your own, a client cannot resume an event that was stored before the upgrade; events live 5 minutes by default.

`provider: 'sqlite'` works now: its `sqlite` option was dropped, so the server did not start. 1.15.14 does the same in all three points.

To change: nothing in most servers. A client or a test of yours that expects `400` for an unknown event expects `200`. A Redis user (ACL) that may only touch `mcp:events:*` needs the keys under your own prefix.

**Before:**

```typescript
// GET / with a Last-Event-ID that the store does not have
// 400
```

**After:**

```typescript
// GET / with a Last-Event-ID that the store does not have
// 200, the stream of the session from now on
```

**Automatic fix:** no

## BC2-456: A Node server can limit open connections and arriving bodies

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Two new options, both without a limit by default, as in 1.15.14:

- **`http.maxConnections`**: the connections the listener holds at once. It closes one more without an answer. An open SSE or Streamable HTTP stream holds its connection.
- **`http.maxPendingBodies`**: the JSON and form requests whose body may still be arriving at the same time. One more answers the request that has waited longest with `503` and `Retry-After`, and closes its connection. While an earlier answer on that connection is still open, it closes without the `503`.

A production server that other machines can reach, and that sets neither, logs one warning at startup (`OPEN_REQUESTS_UNLIMITED`).

A shared local server (`runShared()`) applies both, and now `headersTimeout`, `requestTimeout` and `landingPage` of `http` too.

To change: set both options above what your clients need, or keep such limits at your proxy.

**Before:**

```typescript
// no limit, and no warning
http: { port: 3000 },
```

**After:**

```typescript
http: {
  port: 3000,
  maxConnections: 2_000,
  maxPendingBodies: 200,
},
```

**Automatic fix:** no

## BC2-457: Two apps with an endpoint each both run a scheduled workflow of the same name

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

This concerns servers with `splitByApp` or standalone apps, where an app has an endpoint of its own. The lease of a `trigger: 'schedule'` workflow of such an app now names the app: its key ends in `:app:<app id>`. Before, two such apps with a workflow of the same name shared one lease, and only one of them ran. On a Cloudflare Worker with a clock each ran already. 1.15.14 does the same.

The schedule goes on from its last run under the old key. A scheduled time whose run was still owed there gets one run, not two. While the old key cannot be read, the schedule waits, logs one error and tries again every 20 seconds. While instances of the old and the new version run side by side, a scheduled time can start one run in each.

To change: nothing in most servers. A Redis user (ACL) that names the lease keys one by one needs the new ones, and still has to read the old ones. A server with one endpoint is not affected.

**Before:**

```typescript
// both apps have a workflow 'digest' with trigger: 'schedule': one lease, so only one of them ran
@FrontMcp({ apps: [Sales, Support], splitByApp: true })
```

**After:**

```typescript
// each app has a lease of its own, so both run
@FrontMcp({ apps: [Sales, Support], splitByApp: true })
```

**Automatic fix:** no

## BC2-433: A built command-line program sends only the options it is given

**Package:** `frontmcp` | **Category:** change | **Severity:** medium

In 1.x the program that `frontmcp build --target cli` makes sends `false` for each yes/no option the person leaves out. A tool with an optional yes/no input then gets an answer nobody gave, and there is no way to say no on purpose. In 2.0 an option that is left out is not sent, so the tool's own default applies, or its case for "not given". `--no-late` and `--late false` send `false`. The same holds for the options of a job.

Values are read more strictly. A number option takes a number and nothing else: 1.x reads `--limit 10abc` as 10, and cuts `2.5` to 2 for a whole number, before the tool sees it. A list of numbers keeps all its values, where 1.x keeps the last. A wrong value is a usage error, with exit code 2.

Without `--output json`, the error of a tool goes to stderr as `Error: <message>`, where 1.x writes it to stdout, so stdout has only answers. With `--output json` the result stays on stdout as one document, with `"isError": true`. The exit codes stay as they are: 0, 1 when the tool fails, 2 for a wrong input. The script that starts the program writes its own errors to stderr too.

`dist/cli` and `dist/node` now have a `package.json`. It marks the bundles as CommonJS, so a project with `"type": "module"` can be built, and names the packages they load from `node_modules`. A folder with a `package.json` that no build wrote, as for a deployment with `outDir: '.'`, keeps it, and gets the list as `<name>.package.json`. `install-<name>.sh` and `<name> install` run `npm install` with it, unless the program is a single executable. In 1.x they leave these packages out, and the installed program stops with `Cannot find module '@frontmcp/sdk'`.

To change: in a script, add `--no-<option>` (or `--<option> false`) where the tool must get `false`, and read a tool's error from stderr, or use `--output json`. Where you copy a bundle out of `dist/cli` or `dist/node`, copy its `package.json` along when the target folder is in a project with `"type": "module"`. An installer needs npm and its registry.

**Before:**

```bash
# 1.x: a yes/no option left out is sent as false, and a tool's error is on stdout
orders=$(my-server find-orders)     # sends { "late": false }
```

**After:**

```bash
# 2.0: an option left out is not sent, and a tool's error is on stderr
orders=$(my-server find-orders)     # sends {}
my-server find-orders --no-late     # sends { "late": false }, as --late false does
```

**Automatic fix:** no

## BC2-490: Requests about a background task name it in the `Mcp-Name` header

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Under protocol 2026-07-28 a client repeats `params.taskId` in the `Mcp-Name` header of `tasks/get`, `tasks/update` and `tasks/cancel`, so a proxy can send the request to the instance that runs the task. A 2.0 server answers a request without the header, or with another id in it, with HTTP 400 and `-32020`, as it does for `tools/call`. 1.x reads only the body.

`McpStatelessClient`, `McpTestClient` and the official MCP client send the header. The clients of 1.x do not.

A server with background tasks turned off answers these methods with HTTP 404 and `-32601`, where 1.x says `-32603` or `-32602`. It refuses a tool with `taskSupport: 'required'` with `-32602`, which says that the server runs no tasks.

To change: send the header where your own code builds these requests. Nothing changes for sessions (2025-11-25 and earlier) and over stdio.

**Before:**

```typescript
// 1.x: accepted without the header, and with another name in it
fetch(url, { method: 'POST', headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tasks/get' }, body });
```

**After:**

```typescript
// 2.0: the header repeats params.taskId, as the Tasks extension says
fetch(url, {
  method: 'POST',
  headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tasks/get', 'mcp-name': taskId },
  body,
});
```

**Automatic fix:** no

## BC2-491: A remote app on 2026-07-28 waits for the background tasks of the remote

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

`App.remote()`, `Tool.remote()`, `Resource.remote()` and `Prompt.remote()` take a new option `client`: what this server does as the client of the remote. It counts for remotes on protocol 2026-07-28 (`'2026-07-28'`, or `'auto'` where the remote speaks it).

- `tasks` (default `true`): the remote is told that this server takes background tasks. When a tool runs as one, the call waits for its result. 1.x tells the remote that it takes none, so a tool that needs a task fails with `-32021`.
- `maxWaitMs` (default 300000): the longest such a wait, also for answers to questions. Each question before the task starts the time anew. `transportOptions.timeout` stays the limit on each request. When the time is up, or the caller gives up, the remote is asked to stop the task.
- `input: { onElicit, onSample }`: answers the questions of the remote, during a call or its task. A handler gets the params and `{ appId, authInfo }` of the call. Without a handler a question fails the call, as before. A remote that is called over a session has no use for `input`, `tasks` and `maxWaitMs`; the log says so once at the start.
- `ui: true` tells the remote that its MCP Apps pages can be shown.

An unknown key in `client` stops the start. A remote that is away while its task runs is asked again, with longer and longer pauses, until `maxWaitMs` is over. When the call fails for another reason and the task goes on, the remote is asked to stop it.

Failed calls are repeated less often, on every protocol revision. 1.x calls any tool again after a dropped connection, a timeout, HTTP 408, 425, 429 or 5xx, so a tool can run twice. 2.0 calls a tool again only when:

- the remote surely did not run it: it could not be reached (connection refused, unknown host), or it answered HTTP 429, or 503 with `Retry-After`; or
- the remote lists the tool with `readOnlyHint` or `idempotentHint`, and the failure is one of those of 1.x.

Once the call became a task, or one of its questions was answered, the tool is not called again in any case. `transportOptions.retryAttempts` stays the number of tries, and `0` turns them off.

A call of a remote tool now ends when its caller cancels it, and so does the request to the remote.

To change: set `client: { tasks: false }` for a remote that must answer at once, or a lower `maxWaitMs` when your callers wait less than 5 minutes. Give the tools of your own remotes `idempotentHint: true` where a second run does no harm, so that they are still called again.

**Before:**

```typescript
// 1.x: the remote is told that this server takes no tasks, and a tool that needs one fails
App.remote(url, { name: 'crm', transportOptions: { protocolVersion: '2026-07-28' } });
```

**After:**

```typescript
// 2.0: a call waits for the task, up to 5 minutes; `client` sets how
App.remote(url, {
  name: 'crm',
  transportOptions: { protocolVersion: '2026-07-28' },
  client: { maxWaitMs: 60_000 }, // or tasks: false, to be answered at once as in 1.x
});
```

**Automatic fix:** no

## BC2-492: `McpStatelessClient` takes only the kinds of results it asked for

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x `McpStatelessClient` waits for whatever task a server answers with, for any method. In 2.0 a task is accepted only as the answer to `tools/call`, from a client that declared the Tasks extension in `capabilities`. A handle without a valid id, status or times is refused, and so is any other kind of result the client did not ask for. The error is a `RemoteTaskProtocolError`.

The wait is stricter too. A completed task without a result is an error, where 1.x returns `{}`. Each question of a task is asked and answered once, also over several waits for it. A poll that gets no answer is repeated, with longer and longer pauses, until `maxWaitMs` is over, or without that limit until the server was silent for 5 minutes. The end of the wait also ends a request that still runs. `maxResponseBytes` of a call counts for each answer about its task as well.

The errors have classes of their own, all of them `McpStatelessError`: `RemoteTaskFailedError` (with the code and data of the server), `RemoteTaskCancelledError`, and `RemoteTaskWaitError` when the wait ends before the task does. The last one has `task`, a reference without credentials: save it, and `client.resumeTask(task).wait()` goes on without a second run. A remote app's errors keep their classes.

New: `startTool()` returns the task without waiting, `callTool()` and `request()` take `signal`, `maxWaitMs`, `handlers`, `onTask` and `listen`. `signal` and `maxWaitMs` also end the wait for an answer to a question that the server asks before the task starts; an answer that comes later is not sent. With `listen: true` the client hears of the task over `subscriptions/listen`. FrontMCP servers now grant `taskIds` there, and send `notifications/tasks`.

To change: add `TASKS_CLIENT_CAPABILITY` to the `capabilities` of a client whose server runs tools as tasks.

**Before:**

```typescript
// 1.x: waits for a task although the client declared none
const client = new McpStatelessClient({ url });
await client.callTool('export');
```

**After:**

```typescript
// 2.0: a client that takes tasks says so
import { McpStatelessClient, TASKS_CLIENT_CAPABILITY } from '@frontmcp/sdk';

const client = new McpStatelessClient({ url, capabilities: TASKS_CLIENT_CAPABILITY });
await client.callTool('export', {}, { maxWaitMs: 60_000 });
```

**Automatic fix:** no

## BC2-493: A skill does not publish files and folders whose names begin with a dot

**Package:** `@frontmcp/sdk, @frontmcp/skill-bundles, frontmcp` | **Category:** change | **Severity:** medium

In 2.0 a file or folder whose name begins with a dot stays out of a skill: of its entry in `skills/list` and `skills/get`, of `resources/read` and `resources/directory/read`, of the references and examples that `skills/load` names, of a Worker's bundle, and of what `frontmcp build`, `<bin> install`, `frontmcp skills install` and `frontmcp skills export` copy. So does a link that leads to one. The names above a folder that a skill declares outside its own do not count: the author named that folder. The official MCP server package leaves them out too.

The start warns with the folder and the number of names left out. There is no option to publish them.

To change: rename what clients of the skill need.

**Before:**

```typescript
skills/deploy/SKILL.md
skills/deploy/.templates/service.yaml // 1.x: listed, and read by clients
```

**After:**

```typescript
skills / deploy / SKILL.md;
skills / deploy / templates / service.yaml; // 2.0: a name with a dot in front stays on the server
```

**Automatic fix:** no

## BC2-494: A skill's entry lists its files as they are on disk

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

What `skills/list` and `skills/get` say of a skill is now what a client reads:

- Two skills that MCP serves at one `skill://` path stop the start, with the ids of both. A skill with `visibility: 'http'`, or one whose `availableWhen` does not hold here, takes no path. A skill registered at run time takes the path of one declared in code until it is unregistered, as in 1.x; `registerSkillContent()` refuses a second one there with `INVALID_PARAMS`. Clients refuse a listing that has one URI twice.
- Frontmatter follows YAML 1.2, as other clients of the Skills extension read it: a date stays the text it is (1.x sends `2026-01-01` as `2026-01-01T00:00:00.000Z`), and `<<` is a key and merges nothing.
- A text file that is not UTF-8 is sent as a `blob` with the bytes on disk. 1.x sends text in which some characters are replaced.
- `resources/directory/read` lists folders without files, and answers one with an empty page. 1.x answers `-32602`. It also answers for a skill of a read-only external provider.
- A skill whose files cannot be read is left out of `skills/list`, with a warning in the log, and `skills/get` answers `-32603` for it. 1.x lists it with `resources: "dynamic"`, which tells a client to check no digest. FrontMCP itself no longer sends `"dynamic"`.
- A skill at a path below that of another one (`tools` and `tools/deploy`) owns the files there. The outer skill leaves out its own files below that path, with one warning that names both, since a read of their URIs answers from the inner skill.
- The files of a skill whose `skillPath` has several segments can be read. 1.x lists them and answers `-32602`.
- The log warns once about an entry that clients refuse, such as one with a number in `metadata`.

To change: give one of two skills at one path another `name` or `skillPath`, and write out what `<<` merged.

**Before:**

```typescript
@Skill({ id: 'one', name: 'runbook', … }) // 1.x: both listed as skill://runbook/SKILL.md,
@Skill({ id: 'two', name: 'runbook', … }) // and the first one read
```

**After:**

```typescript
@Skill({ id: 'one', name: 'runbook', … })
@Skill({ id: 'two', name: 'runbook', skillPath: ['ops', 'runbook'], … })
```

**Automatic fix:** no

## BC2-495: The skills client refuses more of what a server sends

**Package:** `@frontmcp/sdk, @frontmcp/testing` | **Category:** change | **Severity:** low

`SkillsExtensionClient`, which `DirectClient` and `McpTestClient.skills` use, checks what the official SDK's client checks:

- `list()` refuses every copy of a skill listed twice. With the new option `skipInvalid` it returns the valid entries, and the others in `invalid`.
- `read()` checks the entry first, and asks only for files inside the skill, also for a skill with `"dynamic"` files. A name matches however it is percent-encoded.
- An answer with two contents for the file, with text and a blob, or with a blob that is not base64 is refused (`reason: 'contents'`).
- A skill above 512 files or 16 MiB is refused before a file is read (`reason: 'limits'`). `limits` raises that.
- An answer may take 6 times the listed size of its file and 64 KiB, so each file within the limits can be read, and a small one cannot fill the memory. On an edge runtime the most is 24 MiB; `maxResponseBytes` sets another.
- Without the extension in the server's capabilities, `list()` returns no skills, and the other methods throw before a request. `readDirectory()` needs `directoryRead`.

To change: raise `limits` for larger skills. A transport of your own passes `maxResponseBytes` on, and may give the server's `capabilities`.

**Before:**

```typescript
const { skills } = await client.skills.list(); // 1.x: a skill listed twice is returned twice
```

**After:**

```typescript
const skills = new SkillsExtensionClient(transport, { skipInvalid: true });
const { skills: valid, invalid } = await skills.list(); // 2.0: refused, or named in `invalid`
```

**Automatic fix:** no

## BC2-496: `publicAccess.resources` decides about every resource that is not a skill

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The rules for skills decide who sees and reads the files of skills. In 2.0 a resource of your own, or of a remote app, whose URI begins with `skill://` follows `publicAccess.resources` like any other resource, for anonymous callers.

To change: list such a resource in `publicAccess.resources` when anonymous callers may read it.

**Before:**

```typescript
auth: { mode: 'public', publicAccess: { tools: [], prompts: [] } }
// 1.x: a resource of your own at skill://notes/today follows the rules for skills
```

**After:**

```typescript
auth: { mode: 'public', publicAccess: { tools: [], prompts: [], resources: ['skill://notes/today'] } }
```

**Automatic fix:** no

## BC2-497: A page does not call a tool whose visibility leaves out the page

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

MCP Apps says who a tool is for in `_meta.ui.visibility`: `'model'`, `'app'` (a page), or both, which is the default. In 2.0 a call that a FrontMCP widget makes (`callTool()` of the bridge, or `ui/callServerTool`) to a tool without `'app'` is answered as one to an unknown tool. The model's calls did not change.

This is no access check. The bridge of the page marks its calls, so a page that leaves out the mark, or calls `window.openai.callTool()`, which cannot carry it, is stopped by its host alone. Protect a tool with `authorities`.

Three more points follow the specification:

- `ui.resourceUri` of a tool has to begin with `ui://`. Another address stops the start.
- A client that names page types in the MCP Apps extension (`mimeTypes`) counts as an MCP Apps host only when `text/html;profile=mcp-app` is one of them. A client that names none counts, as before.
- The page that a tool of a remote app names can be read through your server when the remote leaves it out of its lists of resources. It is then listed. The `_meta` of a remote's resources, such as the domains of a page, is passed on.

To change: add `'app'` to the tools that your widgets call.

**Before:**

```typescript
// 1.x: the widget of another tool can call it too
@Tool({ name: 'delete_order', _meta: { ui: { visibility: ['model'] } }, … })
```

**After:**

```typescript
// 2.0: a tool that both the model and a page call names both, or leaves `visibility` out
@Tool({ name: 'delete_order', _meta: { ui: { visibility: ['model', 'app'] } }, … })
```

**Automatic fix:** no

## BC2-498: The widget bridge uses the names of MCP Apps for the host context and answers its host

**Package:** `@frontmcp/ui, @frontmcp/uipack` | **Category:** change | **Severity:** low

The host context has the names of the specification: `timeZone`, `safeAreaInsets` and `containerDimensions`. The names FrontMCP had before, `timezone`, `safeArea` and `viewport`, hold the same values. A change of the context now brings every field that the host sends, where the class in `@frontmcp/ui/bridge` left out those it did not know.

The bridge script and the class also do this now:

- They answer `ping`, and a method that they do not know with `-32601`. 1.x answers neither.
- The script takes an answer to the handshake that comes after its wait (10 seconds, 1 second beside `window.openai`), says that it is ready, and uses the host from then on.
- The event `tool:result` of the class has `isError` and `_meta`.

To change: nothing at run time. In TypeScript `ExtAppsHostContextChangeParams` is now `Partial<HostContext>`.

**Before:**

```typescript
bridge.getHostContext().safeArea; // 1.x: zeros in a host that sends `safeAreaInsets`
```

**After:**

```typescript
bridge.getHostContext().safeAreaInsets; // 2.0: what the host sent; `safeArea` has it too
```

**Automatic fix:** no

## BC2-499: The methods `skills/search` and `skills/load` have the prefix `frontmcp/`

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`skills/` belongs to the MCP Skills extension (SEP-2640), which has `skills/list` and `skills/get`. The search and the load are FrontMCP's own, so in 2.0 they are `frontmcp/skills/search` and `frontmcp/skills/load`. Their params and results are the same.

The old names work through all of 2.x. The server logs one warning per process when a client uses one of them. They end with 3.0.

The texts that point a client to these requests, such as `instructions` with `mcpResources: false`, have the new names. `searchSkills()` and `loadSkills()` of `connect()` and of a generated CLI send them. A generated CLI goes back to the old names when its daemon still runs a 1.x build. The flows keep their names, `skills:search` and `skills:load`, and so do their spans.

To change: use the new names once all servers of your client run 2.x.

**Before:**

```typescript
// 1.x
await client.request({ method: 'skills/search', params: { query: 'refunds' } }, schema);
await client.request({ method: 'skills/load', params: { skillIds: ['refunds'] } }, schema);
```

**After:**

```typescript
// 2.0
await client.request({ method: 'frontmcp/skills/search', params: { query: 'refunds' } }, schema);
await client.request({ method: 'frontmcp/skills/load', params: { skillIds: ['refunds'] } }, schema);
```

**Automatic fix:** no

## BC2-480: No cursor of an event stream or of the events client passes an event that was not received

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x every notification that `events/stream` sends for one `check()` has the cursor after all of its events, `active` included. A stream that ends in between is opened again behind events that were never sent. In 2.0 `active` has the cursor before them, an event has the one its item gives (`cursor`, new and optional) or else the one before it, and the last event has the cursor `check()` returned. After a cut, a client without item cursors gets the events of that `check()` again, so an item needs its own `eventId`: without one it gets a new id at each read, and a client can't tell that it has the event.

Also on a stream: a heartbeat moves on past published events that are not for its reader. `active` comes first also when the first `check()` fails, then `error`. `maxAgeMs` bounds the replay only, and older items that `check()` returns anyway are left out with `truncated: true`. After a gap from slow reading, the cursor is the last one that was sent.

The events client (`client.events`) keeps the cursor of what your code is done with, in `subscription.cursor` and in the `cursorStore`. An occurrence counts once your loop asks for the next one. In 1.x the cursor moves when an answer arrives, so occurrences that your code has not read when the process ends are lost. In 2.0 they come again, and so does the one your code was working on, or left the loop on.

To change: set `eventId`, and `cursor` where the upstream has a position for each event, on the items of `check()`. Make the handling of an occurrence safe to repeat, by its `eventId`. A test that reads `subscription.cursor` right after an occurrence asks for the next one first.

**Before:**

```typescript
// 1.x: a stream that ends after `active` or the first event goes on after both, so the rest is lost
async check(args, cursor, limits) {
  const page = await tickets.changesSince(cursor, { limit: limits?.maxEvents });
  return { events: page.changes.map((change) => ({ data: change })), cursor: page.position };
}
```

**After:**

```typescript
// 2.0: it goes on after the last event it got; each event keeps its id when it is read again
async check(args, cursor, limits) {
  const page = await tickets.changesSince(cursor, { limit: limits?.maxEvents });
  const events = page.changes.map((change) => ({ data: change, eventId: change.id, cursor: change.position }));
  return { events, cursor: page.position };
}
```

**Automatic fix:** no

## BC2-481: What the server sends for MCP Events follows the schema of the extension

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x three answers of the events methods do not pass the JSON Schema of the MCP Events extension, and a strict client refuses them. In 2.0:

- `events/list` gives every event a `description`: its own, else its `title` (a new option of `@Event`), else its name.
- `deliveryStatus` of a refresh leaves out `failedSince` when nothing failed, where 1.x sends `null`.
- `notifications/events/active` has `heartbeatMs`, the interval of the stream. A client may ask for one with `heartbeatMs` in `events/stream`: it is granted from 5 seconds up to `events.push.heartbeatMs`, which stays the default.

The refresh that ends a suspension of a webhook subscription answers `active: false` with the error, once, so the client learns that deliveries waited; 1.x answers `active: true`. The subscription is active from then on.

On stdio, an open `events/stream` no longer holds the exit of the server for 2 seconds when stdin closes.

To change: compare `failedSince` with `undefined`, or test whether it is set. A client that subscribes anew when it reads `active: false` must not do so: the refresh has already reactivated the subscription. A test that compares the whole `active` notification, or an event without `description` in `events/list`, adds the new field.

**Before:**

```typescript
// 1.x: a healthy webhook subscription, and one that this refresh reactivated, both answer
const { deliveryStatus } = await subscribeAgain();
if (deliveryStatus.failedSince !== null) warn(deliveryStatus); // { active: true, failedSince: null, ... }
```

**After:**

```typescript
// 2.0: failedSince is there only after a failure, and active: false tells of a suspension, once
const { deliveryStatus } = await subscribeAgain();
if (deliveryStatus.failedSince) warn(deliveryStatus); // { active: true, lastError: null, ... }
```

**Automatic fix:** no

## BC2-482: A webhook subscription is known by its arguments as the client sent them

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 1.x the `id` of a webhook subscription is made of its arguments after the event's `inputSchema` parsed them. Two requests that differ as sent and are the same once parsed, by a default, a transform or an unknown key, name one subscription: the second replaces the secret of the first, whose receiver then refuses the deliveries. A changed default also changes the ids of stored subscriptions. In 2.0 the arguments are compared as they were sent, as the MCP Events extension says, so these are two subscriptions. The event's methods get the parsed arguments, as before.

A subscription that 1.x stored and whose id changes is replaced at its next `events/subscribe`: the callback is verified again, the event's `onSubscribe` runs for the new id, and then `onUnsubscribe` with `'unsubscribed'` for the old one. So an event that keeps something for each subscription keeps it by `subscription.id`, not by the arguments. When the request is refused, the old subscription stays. Deliveries of published events that still waited under the old id are dropped; only an event with `check()` gives them again, as it goes on where the old one stood. `events/unsubscribe` finds the old one too.

`events/unsubscribe` for a subscription that does not exist is answered with `NotFound` (`-32023`), as the extension says. In 1.x the answer is `{}`, which ChatGPT (`events.compat: 'sketch'`) still gets. `EventsClient` takes `NotFound` as done; a client of your own that repeats an unsubscribe has to as well.

To change: nothing on most servers. A client sends the same arguments to subscribe, refresh and unsubscribe. A system of yours that keeps the `id` of subscriptions reads the new one from the answer, or from `onSubscribe`.

**Before:**

```typescript
// 1.x: with limit: z.number().default(10), both name one subscription, and the second replaces the secret of the first
await subscribe({ name: 'order.created', arguments: {}, delivery });
await subscribe({ name: 'order.created', arguments: { limit: 10 }, delivery: otherSecret });
```

**After:**

```typescript
// 2.0: two subscriptions; a refresh and events/unsubscribe send what the subscribe sent
await subscribe({ name: 'order.created', arguments: {}, delivery });
await unsubscribe({ name: 'order.created', arguments: {}, delivery });
```

**Automatic fix:** no

## BC2-483: The 2026-07-28 client writes its MCP headers itself, and events have the headers of tools

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Over protocol 2026-07-28 a request repeats parts of its body in HTTP headers, and the two have to agree. A configured header of the same name contradicted the request, or joined it into one value such as `tools/call, tools/list`. So `McpStatelessClient`, and a remote app with `protocolVersion: '2026-07-28'` or `'auto'`, now refuse these names in `headers`: `Accept`, `Content-Type`, `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, `Mcp-Param-*` and `Mcp-Session-Id`. A server with such a remote app does not start, and the error names the header. Remote apps on the session transports are not checked.

The client leaves out more tools whose `x-mcp-header` annotations break the rules of the specification, with a warning that names the reason: an annotation has to be a string, on an argument of the type `string`, `integer` or `boolean`, reached from the root of the input schema through `properties` only. One behind `items`, `anyOf` or `$ref`, or on an argument without a type, was ignored before, and the tool was listed.

An argument of an event that is marked with `x-mcp-header` works as one of a tool: under protocol 2026-07-28 the server reads its `Mcp-Param-*` header on `events/poll`, `events/stream`, `events/subscribe` and `events/unsubscribe`, and answers `400` with `-32020` when it is missing or says something else than the body. Clients of FrontMCP send it. A client of your own has to, for events with such a mark. The check now covers the first call to a tool of a remote app too, and a request without `Mcp-Name` that names no protocol version, on a server that serves 2026-07-28 by default: such a request may leave the headers out, and one it sends has to agree with the body. A caller whom no list shows the tool or event is not told of the header: it gets the answer for a name the server does not have, or the refusal of the event's `authorities`.

New: `listEvents()` and `registerInputSchema('events', name, inputSchema)` tell the client the marks of events. A call refused with `-32020` is sent once more when the server lists another schema by now. The client keeps the caller's own `_meta` keys, such as `progressToken` and `traceparent`; the protocol version, client name, capabilities and log level stay its own.

**Before:**

```typescript
App.remote('https://crm.example.com/mcp', {
  name: 'crm',
  transportOptions: {
    protocolVersion: 'auto',
    headers: { 'X-Tenant': 'acme', Accept: 'application/json' }, // sent beside the client's own Accept
  },
});
```

**After:**

```typescript
App.remote('https://crm.example.com/mcp', {
  name: 'crm',
  transportOptions: {
    protocolVersion: 'auto',
    headers: { 'X-Tenant': 'acme' }, // Accept is refused at the start
  },
});
```

**Automatic fix:** no

## BC2-484: The events client asks only servers that announce MCP Events, and follows their heartbeat

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`client.events` of `connect()` and of `McpTestClient` sends no `events/*` request to a server whose capabilities do not name `io.modelcontextprotocol/events`: `list()` and `subscribe()` reject with `EventsNotSupportedError` (`EVENTS_NOT_SUPPORTED`). In 1.x the request is sent, and the server refuses it with `-32601`. A transport of your own is asked as before, unless it has the new method `serverSettings()`.

A push stream is opened again when it was silent for three of the heartbeat intervals that the server granted. In 1.x it is after 60 seconds, whatever the interval; this stays for a server that grants none, and `heartbeatTimeoutMs` still sets a fixed time. The waits before a retry have a random part: between once and twice the time of 1.x, up to 60 seconds. An event whose `x-mcp-header` marks break the rules is left out of `list()`, with a warning, and `subscribe()` to it rejects with `EVENT_DEFINITION_INVALID`.

After `events.close()` the client takes no new subscription: `subscribe()` rejects with `EVENTS_CLIENT_CLOSED`. An event or a delivery without a `cursor` leaves the position as it was; in 1.x it set it to "from now", so a reconnection skipped what came meanwhile.

New: `httpEventsTransport(client)` subscribes to a remote server over HTTP, on a `McpStatelessClient`. `heartbeatMs` asks the server for an interval. `onListChanged` is told of the event types when they are others than before.

**Before:**

```typescript
// 1.x: the refusal of a server without events
const events = await client.events.list().catch((error) => (error.rpcCode === -32601 ? [] : Promise.reject(error)));
```

**After:**

```typescript
// 2.0: the client knows before it asks
const events = await client.events
  .list()
  .catch((error) => (error instanceof EventsNotSupportedError ? [] : Promise.reject(error)));
```

**Automatic fix:** no

## BC2-485: The startup list of state kept in memory names webhook subscriptions

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A production server lists at startup what it keeps in memory. The list now has the webhook subscriptions to events and their deliveries, when the server offers an event by webhook and `events.store` is not set. They end with the process, and clients get no events until they subscribe again. With `storage: { memory: 'error' }` such a server does not start any more.

**Before:**

```typescript
@FrontMcp({
  // webhook subscriptions in memory, which the startup did not mention
  storage: { memory: 'error' },
})
```

**After:**

```typescript
@FrontMcp({
  storage: { memory: 'error' },
  events: { store: { redis: { host: 'redis.internal' } } },
})
```

**Automatic fix:** no

## BC2-486: A JWT_SECRET under 32 bytes is not used as a key for requestState or connect links

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The server signs the `requestState` of MCP 2026-07-28 (`elicit()`, `sample()`) and the connect links of `authProvidersVault` with `VAULT_SECRET`, else with `JWT_SECRET`. A `JWT_SECRET` under 32 bytes is not used as a key for them any more, as it is not for tokens in production: without a `VAULT_SECRET`, each process then signs with a random key of its own, and one warning at startup names the variable.

This changes something for a `transparent` server that runs on several instances, or that restarts often, with a `JWT_SECRET` that short. A question answered on another instance is asked again, and a connect link opens only on the instance that made it. In production, the other modes already refuse to start with such a `JWT_SECRET`.

Set `VAULT_SECRET`, or a `JWT_SECRET` of 32 bytes or more, to the same value on every instance.

**Before:**

```bash
# transparent sign-in, two instances
JWT_SECRET=a-short-one
```

**After:**

```bash
# the same value on every instance, 32 bytes or more: openssl rand -hex 32
VAULT_SECRET=<value>
```

**Automatic fix:** no

## BC2-487: A server on Vercel's edge runtime reads its environment variables

**Package:** `@frontmcp/utils` | **Category:** change | **Severity:** medium

A server on Vercel's edge runtime reads the variables of the project, as one on Node does. In 1.x it ignored without a word what FrontMCP reads itself, such as `FRONTMCP_LOG_LEVEL`, `FRONTMCP_PUBLIC_HOST`, `UPSTASH_REDIS_REST_URL` and its secrets. In your own code, `getEnv()`, `getEnvFlag()` and `isDebug()` of `@frontmcp/utils` read `process.env` there too. In a page they find nothing, as before. Cloudflare Workers always read their variables.

Vercel gives the same variables to every function of a project, so one set for the Node functions counts now:

- **`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`:** a store of `type: 'auto'` (approvals, CodeCall runs, result handles) is in Upstash, and no longer in the memory of each instance. In production the server does not start without the package `@upstash/redis`.
- **`KV_REST_API_URL` and `KV_REST_API_TOKEN` without the two above:** a production server with such a store does not start (BC2-052), also when `REDIS_URL` is set.
- **`REDIS_URL` and `REDIS_HOST`:** a store of `type: 'auto'` passes over them, as the runtime cannot open the TCP connection Redis needs. It stays in memory, and one warning names the variable.
- **`JWT_SECRET` under 32 bytes:** no production server starts with it, except in `transparent` mode. In development, `VAULT_SECRET_PREVIOUS` needs a `VAULT_SECRET` when `authProvidersVault` has a shared store.
- **`FRONTMCP_HTTP_ENTRY_PATH`:** the server answers at this path and no longer at the root, unless `http.entryPath` is set.
- **`FRONTMCP_PUBLIC_HOST`, `FRONTMCP_LOG_LEVEL`, `FRONTMCP_CORS_*`, `FRONTMCP_CSP_*`, `DEBUG` and `FRONTMCP_PERF`** do what they do on Node. `FRONTMCP_SERVERLESS` and `FRONTMCP_STDIO` start nothing there: `createFetchHandler()` serves the server.

To change: compare the variables of the project with this list. Install `@upstash/redis` and set its two variables to keep state for all instances, or set `type: 'memory'` on a store that may stay in each instance.

**Before:**

```bash
# Vercel project, server on the edge runtime: both were ignored, and approvals were in the memory of each instance
KV_REST_API_URL=https://my-store.upstash.io
KV_REST_API_TOKEN=<token>
```

**After:**

```bash
# the same store, over HTTP (npm i @upstash/redis): every instance finds the approvals
UPSTASH_REDIS_REST_URL=https://my-store.upstash.io
UPSTASH_REDIS_REST_TOKEN=<token>
```

**Automatic fix:** no

## BC2-359: createEdgeMcp() serves every app at its own path, and /metrics

**Package:** `@frontmcp/edge` | **Category:** change | **Severity:** low

`createEdgeMcp()` serves each endpoint where the Node server, `createFetchHandler()` and the `cloudflare` build serve it: the server's own apps at `http.entryPath` (the root `/` without it), and each `standalone` app, such as `DashboardApp`, and each app of a `splitByApp` server at `<entryPath>/<app id>`, with its routes, its sign-in pages and its discovery documents. In 1.x it served one endpoint, at the entry path.

- **`splitByApp`:** the first app moves from the entry path to `<entryPath>/<app id>`. The entry path answers `404`, with the paths of all endpoints.
- **Every app is `standalone`:** the first app moves to `<entryPath>/<app id>` too. The entry path serves only what the server itself declares (its `tools`, `resources`, `prompts` and `plugins`), so a client that stays there gets lists without the app's entries, and no error.
- **Apps that the old address did not serve are reachable now:** the `standalone` apps beside the server's own, and the other apps of a `splitByApp` server, with the sign-in and the tokens they have on Node. An app without an `auth` of its own has the server's, so each of them takes a token that the server's sign-in takes. An app with `auth: { mode: 'public' }`, and every app of a public server, is open to everyone who reaches the Worker. The dashboard stays off outside development unless `DashboardPlugin.init({ enabled: true })` turns it on.
- **A function in `http.cors.origin`** is asked for each origin, as on Node, also by `createFetchHandler()` and the `cloudflare` build. In 1.x those hosts ignored it with a warning and gave no origin the CORS headers. An origin is refused when the function throws, rejects or answers nothing. Pages of the origins it allows can call the server from the browser now, with the visitor's cookies when `credentials: true` is set.
- **`metrics: { enabled: true }`** serves `/metrics`, or `metrics.path`, to those `metrics.auth` lets in. In 1.x the option had no effect there. The Worker refuses to start, as with `createFetchHandler()`, when the variable that holds the token of `auth: 'token'` is not set (`MetricsTokenNotConfiguredError`), when an endpoint of the server is at that path (`MetricsPathConflictError`), and when the entry does not hand over `@frontmcp/observability` (`MetricsObservabilityMissingError`). Each isolate counts its own requests. On every host, `metrics` without the package `@frontmcp/observability` fails the start, also when `metrics.include` leaves out `process`: in 1.x such a server started, and each scrape failed.

To change: a Worker that sets `metrics: { enabled: true }` and calls `createEdgeMcp()` in an entry of its own does not start after the update until that entry calls `registerOptionalModule('@frontmcp/observability', observability)`; without use for `/metrics`, take `metrics` out. A Worker that `frontmcp build --target cloudflare` builds hands the package over by itself. With `auth: 'token'`, also set the token as a secret. Before the update, check which apps the server has, and which of them are `standalone`. For one that is to stay closed, give it its own `auth` or take it out of `apps`. Then point each client of an app that moved at `<entryPath>/<app id>`. Sessions are not carried over, so clients initialize again there. In `transparent` mode, a token for the old address is taken at the new one when its audience is the server's address, without the app, or the configured `expectedAudience`; other clients sign in again, and a token for the address of one app is taken at that app alone.

**Before:**

```typescript
// BillingApp answers at https://mcp.example.com/, and SupportApp nowhere
export default createEdgeMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [BillingApp, SupportApp],
  splitByApp: true,
  auth,
});
```

**After:**

```typescript
// BillingApp answers at https://mcp.example.com/billing, and SupportApp at https://mcp.example.com/support
export default createEdgeMcp({
  info: { name: 'desk', version: '2.0.0' },
  apps: [BillingApp, SupportApp],
  splitByApp: true,
  auth,
});
```

**Automatic fix:** no

## BC2-360: The dashboard page sends POST to the dashboard path

**Package:** `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** low

The page of `DashboardApp` reads its graph with one request, a `tools/call` in `POST` to the dashboard's MCP endpoint: `/dashboard`, after the server's `entryPath`. In 1.x it opened an event stream at `/dashboard/sse` and sent its call to `/dashboard/message`, which a Worker does not serve, nor a server whose `transport.protocol` leaves the old SSE transport out. The page now shows its graph there too. A page of your own (`cdn.entrypoint`) keeps its `sseUrl` and its two paths.

To change: nothing, unless something before the server lets requests through by path or adds a credential to them. A proxy, firewall or path rule that knows only the two old paths stops the page's request, and the page shows the refusal instead of its graph. Add `POST` on the dashboard's path. Take `/dashboard/sse` and `/dashboard/message` away, unless a page of your own or an older client uses them. A proxy that adds the credential of the server's sign-in must do so only after it has checked the visitor's own sign-in, because `POST` on this path can call every tool of the dashboard. The two old paths can do the same, so nothing more is reachable than through them.

**Before:**

```nginx
# The proxy before the server lets the dashboard page's requests through
location = /dashboard { limit_except GET { deny all; } proxy_pass http://mcp; }
location = /dashboard/sse { proxy_pass http://mcp; }
location = /dashboard/message { proxy_pass http://mcp; }
```

**After:**

```nginx
# The page and its request use one path
location = /dashboard { limit_except GET POST { deny all; } proxy_pass http://mcp; }
```

**Automatic fix:** no

## BC2-500: A frontmcp.config in a parent folder is loaded when only its owner can change it

**Package:** `frontmcp` | **Category:** change | **Severity:** medium

The `frontmcp` commands look for `frontmcp.config.*` in the folder they run in, and then in the folders above it. In 2.0 a config found in a folder above is loaded when it is a regular file of yours or of root, not a symbolic link, and nobody else can write to it, to its folder, or to a folder above that one (a shared folder with the sticky bit, such as `/tmp`, may be further up, but not hold the config itself). The write access of your own private group is no access of somebody else, so a checkout made with a umask of `002`, as on Ubuntu or Fedora, is loaded: the group is the one the command runs with, has the number or the name of your user, and `/etc/passwd` and `/etc/group` name nobody else in it. Outside macOS the group's access counts as yours only where `/usr/bin/getfacl` (package `acl`) shows that no access control list names another user or group for the config, its folder or a folder above it that the group can write to; without that program it counts as the access of somebody else. On macOS, where a list is apart from the mode, `/bin/ls -led` shows the lists of the config, its folder and every folder above it, and none may allow another user or group more than to read; your private group counts as yours there when `/etc/group` names it, and when the program fails or its answer is unclear, the config is not loaded. When root runs the command, a config of the user who owns the folder it runs in counts like one of root, as in a container with a project of the host. That user's private group counts too; on macOS, and where `/etc/nsswitch.conf` names a directory service, it does when `/etc/group` gives it the name of the user. Otherwise the command ends with an error that names the file or folder and the reason. A config in the folder the command runs in, and one named with `--config` or `FRONTMCP_CONFIG`, are loaded as they are. Nothing changes on Windows.

To change: nothing where folders are created with a umask of `022`, or of `002` with a private group for each user and `getfacl` installed. The command ends with the error where several users have write access through a group or an access control list, where your private group can write and `getfacl` is missing, as in many container images (install the package `acl`, or take the access away), where `/bin/ls` of macOS cannot show the lists, on a disk mounted with every permission, as Windows drives are in WSL, on a CI runner that clones with a umask of `0`, and where another user owns the config or a folder above it. That can be so in a container that runs as a user of its own on a mounted folder of the host, and for root when the config and the folder the command runs in have different owners. Name the file there, with `--config` or `FRONTMCP_CONFIG`, or run the command in the folder that holds the config. Or take the access away with `chmod go-w` on the folder and the config, where modes can be changed; git writes a file that a pull changes with the modes of the umask again. On macOS `chmod -N` takes an access control list away. Replace a config that is a symbolic link with a `.ts` or `.js` file that imports the shared one.

**Before:**

```bash
# A workspace that the group `team` can write to, and a command run in apps/billing
$ ls -ld workspace workspace/frontmcp.config.ts
drwxrwxr-x  alice  team  workspace
-rw-rw-r--  alice  team  workspace/frontmcp.config.ts
```

**After:**

```bash
$ chmod go-w workspace workspace/frontmcp.config.ts
$ ls -ld workspace workspace/frontmcp.config.ts
drwxr-xr-x  alice  team  workspace
-rw-r--r--  alice  team  workspace/frontmcp.config.ts
```

**Automatic fix:** no

## BC2-501: compileSkilledBundleFromOpenApi reads no other document unless refResolution allows it

**Package:** `@frontmcp/skill-bundles`, `@frontmcp/adapter-openapi` | **Category:** change | **Severity:** low

`compileSkilledBundleFromOpenApi()` loads an OpenAPI document with the defaults of `OpenapiAdapter`: a `$ref` to another document, such as `https://schemas.example.com/plan.json`, is not read. An operation of a skill whose input or answer needs one throws an error that names the reference. The new option `refResolution` says which documents may be read, with the fields of the adapter's `loadOptions.refResolution`. In both, a `$ref` to another document is read only when `allowedProtocols` lists its protocol: `allowInternalIPs` and `allowedHosts` say from where, and open nothing by themselves. They say nothing of the servers that the tools call (BC2-518). A `$ref` inside the document (`#/components/...`) is resolved as before, and one in an operation that no skill names does not matter. The function changes in two more ways in 2.0: it refuses an `operationId` that several operations have (BC2-519), and gives no input for a header parameter that names the client (BC2-521).

To change: nothing for a document that holds its own schemas. For one that refers to others, pass `refResolution` with the protocol and the hosts you trust, or put the schemas in the document. An adapter whose `loadOptions.refResolution` has no `allowedProtocols`, and whose document has such a `$ref`, needs the protocol added; its log names each `$ref` that stays unresolved.

**Before:**

```typescript
const bundle = await compileSkilledBundleFromOpenApi(openapiDocument, skills, {
  bundleId: 'acme:billing',
  version: '1.0.0',
});
```

**After:**

```typescript
const bundle = await compileSkilledBundleFromOpenApi(openapiDocument, skills, {
  bundleId: 'acme:billing',
  version: '1.0.0',
  refResolution: { allowedProtocols: ['https'], allowedHosts: ['schemas.example.com'] },
});
```

**Automatic fix:** no

## BC2-502: FetchCredentialMiddleware takes the origins of its providers

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

`FetchCredentialMiddleware`, which sends the token of a `TokenAccessor` outside `authProviders`, takes a third argument in 2.0: `originsOf(provider)`, which answers the origins that the provider's token is for. An entry is an exact origin (`https://api.example.com`), or names every subdomain of a host (`https://*.example.com`). A request to any other origin, and any request of a provider without origins, is refused with `CredentialOriginNotAllowedError` before the token is read. These are the rules of `this.fetch()` and `providerHeadersCredentials()` (BC2-010). `this.fetch()` itself does not use the class, so the `origins` of `authProviders` stay as they are. For a host that only a wildcard entry allows, both connect to the addresses that were checked, which have to be public (`198.18.0.0/15`, for example, is not): a `Request` can then have a body of 10 MiB, and a request with a `dispatcher` of its own, such as a proxy, is refused with the same error.

`applyCredentials()` answers the fetch that does so as `send`, beside `init` and `url`, where the runtime has one. Your own `fetch` looks the host up again, and connects to the address it finds then.

To change: pass `originsOf` where your code makes a `FetchCredentialMiddleware`, and send the request with `send` when the answer has it: `const { init, url = target, send = fetch } = await middleware.applyCredentials(target, request)`, then `send(url, init)`. The second argument, `appliers`, keeps its place: pass `undefined` for none. To use a `dispatcher`, or an address that is not public, list the exact origin of the host. Give a body of more than 10 MiB as a stream in `init.body`.

**Before:**

```typescript
const middleware = new FetchCredentialMiddleware(tokenAccessor, { maps: queryApplier('key') });
```

**After:**

```typescript
const origins: Record<string, string[]> = { maps: ['https://maps.example.com'] };
const middleware = new FetchCredentialMiddleware(
  tokenAccessor,
  { maps: queryApplier('key') },
  (provider) => origins[provider],
);
```

**Automatic fix:** no

## BC2-503: A token for skills HTTP with auth 'bearer' names its audience

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

With `skillsConfig: { auth: 'bearer' }`, `/llm.txt`, `/llm_full.txt` and `/skills` take a token of `skillsConfig.jwt.issuer` that names one audience: `skillsConfig.jwt.audience`, or, without that option, the server's own address, as the MCP endpoint does in transparent mode. The address is `FRONTMCP_PUBLIC_URL`, the one host in the allowed hosts, or the production address on Vercel, each with the `entryPath` and without it; in development and tests it is the loopback address on `http.port`. These are tokens of that issuer, not the ones the server issues itself (BC2-526). In 2.0 a token without that audience gets a 401, and the log names the audiences the server expects. A server without `jwt.audience` whose allowed hosts name several hosts does not start (`AUTH_CONFIGURATION_ERROR`), and one that knows no address of its own logs a warning at startup and answers these endpoints with a 500.

Without `FRONTMCP_PUBLIC_URL`, the address has the scheme of the connection, on these endpoints as on the MCP endpoint. Behind a proxy that ends TLS that is `http`, so a token for `https://<host>` gets a 401: set `FRONTMCP_PUBLIC_URL=https://<host>`, or `FRONTMCP_TRUST_PROXY=true` where your proxy sets `X-Forwarded-Proto` itself.

Unchanged: servers that set `jwt.audience`, and `auth: 'inherit'`, `'api-key'` and `'public'`. To change: set `skillsConfig.jwt.audience` to the audience your identity provider puts in the tokens for these endpoints, or have the provider issue tokens for the server's address. In code of your own, `createSkillHttpAuthValidator(skillsConfig, logger, serverAudiences)` takes the audiences for a configuration without `jwt.audience`; `authorizeSkillHttpRequest()` finds them itself. A validator made there answers 500 when the address of the issuer's keys is an `http:` one off the loopback host.

**Before:**

```typescript
skillsConfig: {
  enabled: true,
  auth: 'bearer',
  jwt: { issuer: 'https://login.example.com' },
},
```

**After:**

```typescript
skillsConfig: {
  enabled: true,
  auth: 'bearer',
  jwt: { issuer: 'https://login.example.com', audience: 'skills-api' },
},
```

**Automatic fix:** no

## BC2-504: A subscription follows the feature flag of its resource, and runs the hooks of its app

**Package:** `@frontmcp/plugin-feature-flags`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 the feature flag plugin decides on `resources/subscribe` as it does on `resources/read`: while the flag of a resource or a resource template is off for the caller, a subscription is answered `FEATURE_FLAG_DISABLED` (403) with the remedy that names the flag, and a 2026-07-28 `subscriptions/listen` stream leaves the URI out of its acknowledgement. The server asks again before each `notifications/resources/updated`, so a subscription made while the flag was on pauses while it is off and goes on once it is on again. `resources/unsubscribe` works in both cases.

Hooks on `resources:subscribe` now belong to an app as those on `resources:read-resource` do: a hook of a plugin installed on an app runs for the resources of that app. The flow has two more stages, `useResourceHooks` and `checkAppLoaded`, and a subscription to a resource of a lazy app imports the app first (`LAZY_APP_LOAD_FAILED` when it does not load).

Unchanged: a resource without `featureFlag`, and the hooks of a plugin on the server or with `scope: 'server'`. To prepare: have the client treat a refused subscription as it treats a refused read, and give a hook that is to see the subscriptions of every app `appliesTo: 'all-apps'`, or install its plugin on the server.

**Before:**

```typescript
// Runs for a subscription to any resource of the server
@(FlowHooksOf('resources:subscribe').Will('subscribe'))
note(ctx: FlowCtxOf<'resources:subscribe'>) {}
```

**After:**

```typescript
// Runs for the resources of the plugin's app without the option
@(FlowHooksOf('resources:subscribe').Will('subscribe', { appliesTo: 'all-apps' }))
note(ctx: FlowCtxOf<'resources:subscribe'>) {}
```

**Automatic fix:** no

## BC2-505: A field that a plugin enforces needs a hook on every flow that serves the entry

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A server does not start when an entry declares a field that only a plugin enforces (`@Plugin({ enforcesMetadata })`) and no such plugin covers the entry. In 2.0 a plugin covers an entry when it has a hook on each flow that serves it: `tools:call-tool` for a tool or an agent; `resources:read-resource`, `resources:subscribe` and `completion:complete` for a resource or a resource template; `prompts:get-prompt` and `completion:complete` for a prompt; `skills:filter` for a skill. For a resource or a prompt inside an `@Agent`, the read or the get is enough. `UnenforcedMetadataError` names the flows that are left out. A server that is built with its first request, as a Worker is, refuses that request and the ones after it instead.

The check now reads jobs and workflows too. A job is covered by a hook on `jobs:execute-job`; nothing covers a workflow. `approval` and `featureFlag`, whose plugins have no hook there, stop the start on both.

Unchanged: `ApprovalPlugin` and `FeatureFlagPlugin` cover their entries as they are, and so does a plugin of your own that enforces a field on tools or skills only. To prepare: add the hooks that are missing, and say who may run a job or a workflow with `permissions`.

**Before:**

```typescript
@Plugin({ name: 'embargo', enforcesMetadata: ['embargo'] })
export class EmbargoPlugin {
  @(FlowHooksOf('resources:read-resource').Will('execute'))
  read(ctx: FlowCtxOf<'resources:read-resource'>) {
    assertNoEmbargo(ctx.state.resource);
  }
}
```

**After:**

```typescript
@Plugin({ name: 'embargo', enforcesMetadata: ['embargo'] })
export class EmbargoPlugin {
  @(FlowHooksOf('resources:read-resource').Will('execute'))
  read(ctx: FlowCtxOf<'resources:read-resource'>) {
    assertNoEmbargo(ctx.state.resource);
  }

  @(FlowHooksOf('resources:subscribe').Will('subscribe'))
  subscribe(ctx: FlowCtxOf<'resources:subscribe'>) {
    assertNoEmbargo(ctx.state.resource);
  }

  @(FlowHooksOf('completion:complete').Will('complete'))
  complete(ctx: FlowCtxOf<'completion:complete'>) {
    assertNoEmbargo(ctx.state.resource);
  }
}
```

**Automatic fix:** no

## BC2-506: The page of a tool follows its feature flag

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-feature-flags` | **Category:** change | **Severity:** medium

In 2.0 the page of a tool with a `ui` follows what the feature flag plugin decides about the tool, as it follows the tool's `enabled` (BC2-272). While the flag is off for the caller, `resources/read` and `resources/subscribe` of `ui://widget/<tool>.html` answer as for a tool that does not exist, and so does the route of a `servingMode: 'direct-url'` page. The SDK asks the `tools:filter` flow, so a plugin of your own that leaves a tool out there keeps the page of that tool from the caller too.

A frame that opens a `direct-url` page sends no credentials, so its flag is evaluated for a caller without a user id: a flag that is on for some users only keeps that page off: the route answers 404 to everyone, and logs nothing. The answer for a route holds for a second.

Unchanged: the page of a tool without `featureFlag`, or whose flag is on for everyone. To prepare: serve the page of a tool that is on for some users with `servingMode: 'static'`, which each caller reads through the host.

**Before:**

```typescript
@Tool({
  name: 'sales_chart',
  featureFlag: 'charts-pilot', // on for some users
  ui: { template: SalesChart, servingMode: 'direct-url' },
})
```

**After:**

```typescript
@Tool({
  name: 'sales_chart',
  featureFlag: 'charts-pilot', // on for some users
  ui: { template: SalesChart, servingMode: 'static' },
})
```

**Automatic fix:** no

## BC2-507: An error result of a tool is the script's in CodeCall, whatever its code

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

A CodeCall run stops at a call that needs the client or the user first: input, credentials, an authorization, a missing client capability. In 2.0 only an error raised in the server is such a request: one that a tool throws or passes to `this.fail()` (`ToolCredentialsRequiredError`, `AuthorizationRequiredError`), or that the call's own checks raise. An error result that a tool answers with (`isError: true`), such as a result of a remote MCP server, is the tool's answer under every `_meta.code`. The script catches it as any failed call (`EXECUTION`, with the text of the result) and goes on; uncaught, `codecall.execute` answers `status: 'tool_error'` with that text.

Unchanged: a direct `tools/call` and `codecall.invoke` of such a tool, which answer with the tool's result as it is. To prepare: a tool of your own that needs the user to connect an account throws the error instead of answering with a result. For a tool of a remote server that does, call the tool with `codecall.invoke` to get its result.

**Before:**

```typescript
async execute() {
  return {
    isError: true,
    content: [{ type: 'text', text: 'Connect GitHub first' }],
    _meta: { code: 'TOOL_CREDENTIALS_REQUIRED' },
  };
}
```

**After:**

```typescript
async execute() {
  throw new ToolCredentialsRequiredError({ toolId: 'github-deploy', providers: ['github'] });
}
```

**Automatic fix:** no

## BC2-508: A skill is served by name where its `visibility` says

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A skill's `visibility` says where it is served, and `availableWhen.surface` to whom. In 2.0 every flow that serves a skill by its name, path or URI goes by them, as the lists do. Over MCP, a skill with `visibility: 'http'` is not found by `frontmcp/skills/load`, and one of a read-only external provider not by `skills/get`, `resources/read` and `resources/subscribe` either. `resources/subscribe` answers for a skill that is offered to agents only as for one that does not exist, and no update of it is sent. `GET /skills/{id}` answers a skill with `visibility: 'mcp'` with the 404 of an unknown one.

A skill with a field that only a plugin enforces (`featureFlag`, or a field of `@Plugin({ enforcesMetadata })`) needs that plugin, as every entry does (BC2-505): a server does not start when the plugin is installed on another app than the skill's and its `skills:filter` hook has no `appliesTo`. A skill of an external provider, or one registered at run time, is left out of every flow while no plugin covers it, and the server logs why, once for each skill.

Unchanged: skills without these fields, and `hideFromDiscovery`, which leaves a skill out of lists and serves it by name. To prepare: a skill that clients load over MCP has `visibility: 'both'` (the default) or `'mcp'`.

**Before:**

```typescript
@Skill({
  name: 'release-notes',
  description: 'How to write release notes',
  instructions: { file: './release-notes.md' },
  visibility: 'http', // loaded over MCP by name
})
export class ReleaseNotesSkill {}
```

**After:**

```typescript
@Skill({
  name: 'release-notes',
  description: 'How to write release notes',
  instructions: { file: './release-notes.md' },
  visibility: 'both',
})
export class ReleaseNotesSkill {}
```

**Automatic fix:** no

## BC2-509: A task that runs longer than its ttl is kept, and counted, until it ends

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

The `ttl` of a background task says how long the server keeps it, and stops no tool. In 2.0 a task that runs longer is kept until it ends: `tasks/get` and `tasks/list` answer it as `working`, `tasks/cancel` cancels it, and it counts against `tasks.maxConcurrentPerSession` as any unfinished task does. How it ended can be read for one minute more. A task is held this way in every task store and with every runner, for as long as the process that runs it says that it lives. No option brings back the end at the ttl.

Unchanged: a task that ends within its ttl is kept until the ttl is over; one that waits in `input_required` expires with its ttl and gives its place back, or about two and a half minutes after it began to wait when its ttl was over by then; and the `ttl` in the answers is the one the task was given. To prepare: give a tool that may never end a `timeout`, so that its tasks do not use up the places of a caller, and have a client that leaves tasks behind cancel them.

**Before:**

```typescript
// Ends whenever the upstream answers
@Tool({
  name: 'export_report',
  inputSchema: {},
  execution: { taskSupport: 'optional' },
})
```

**After:**

```typescript
@Tool({
  name: 'export_report',
  inputSchema: {},
  execution: { taskSupport: 'optional' },
  timeout: { executeMs: 10 * 60_000 }, // `this.signal` is aborted after 10 minutes
})
```

**Automatic fix:** no

## BC2-510: A condition in a rule needs two values it can compare

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** high

In 2.0 a condition of `authorities` compares two values, the one its `path` reads (`input.*`, `claims.*`, `user.*`, `env.*`) and its `value`, and needs both. A value that is absent, `null`, an empty text or an empty list counts as missing. A condition with a missing value cannot be checked, so the rule denies: for `match` and every operator, `neq` and `notIn` included, and under `not`, `allOf` and `anyOf`, for every kind of entry, HTTP routes too. What has no arguments has no value for `input.*`: a skill or a fixed-URI resource with a rule on it is refused, and `completion/complete` gives no values for a template or a prompt with one. The same holds for a relationship whose `resourceId` reference gives no text or an empty one, or whose caller has no `user.sub`. Two operators decide without a value: `empty` (new in 2.0) is `true` for each way it is missing and `false` for a value, and `exists` decides on a value that is there and on one that is absent or `null`, and denies on an empty one. Neither decides on a claim whose path goes through a value that is no object: `claims.org.status` of a token with `org: 'acme'` is unreadable, not missing, so the rule denies. On an argument both decide: `input.filter.team` of a call with `filter: 'sales'` is missing. The denial says which value is missing (`'claims.status' could not be checked: it is missing`).

A condition also denies, under `not` too, when its operator does not compare values of these two types. Nothing is converted: `eq`, `neq` and `match` compare two texts, two finite numbers or two booleans; `in` and `notIn` one of these with a list that has items of its type; `gt`, `gte`, `lt` and `lte` two finite numbers, so not a numeric text such as `'5'`; `contains` two texts, or a list with a value of the type of its items; `startsWith`, `endsWith` and `matches` two texts. A guard, a custom evaluator or a relationship resolver that gives no answer (`undefined`, `null`) denies under `not` too.

`roles` and `permissions` read a claim that is a list of texts, or one text of names with spaces between them. A token without the claim, or with `null` or an empty one, is a caller who has none, as in 1.x: `not: { roles: { any: ['suspended'] } }` is how to write everyone without a role, and admits them. A claim that is there in another shape (an object, a number, a list with anything but texts in it) gives no list, so every rule on it denies, `roles: { any }`, conditions on `user.roles` and `not` around either included. The same holds for a `claimsMapping` path that stops at a text, a number or a list, and for the `roles` and `permissions` a `claimsResolver` returns, whose type is a list: a text (`'active,suspended'`, one name alone too), `undefined` and `null` are no answer. While either list can't be read (`ctx.user.unreadable` names it), guards, custom evaluators and the relationship resolver are not called and are undecided, so a rule that needs one denies, under `not` too, whether its code reads that list or not. The server logs once that a resolver gave a text. Split it into its names in the resolver, and return `[]` for a caller who has none. Names are compared whole: a rule under `not` that relied on a part of a text, `suspended` for `suspended-user`, admits that caller once the resolver returns a list: return the names the rules use.

Rules combine so: false wins in `allOf`, true wins in `anyOf`, both are undecided otherwise, `not` keeps an undecided rule undecided, and only a rule that is true grants. An undecided part stops no evaluation: for a caller whose two lists can be read, the guards, custom evaluators and relationship resolvers after it run, though the caller is refused.

When the server starts, it logs one warning for each rule that denies where a value is missing and doesn't say so: a rule with `neq`, `notIn` or `not`, or one that compares with `null` or an empty text, on something a caller or a call can be without. It names the entry or the profile, the path and the operator. A rule that says what a missing value gets, with `empty` or `exists`, is not named, nor is one on an argument the `inputSchema` requires or gives a default that is a value. That goes too for a rule that says it only for the object around the value (`claims.org` beside `claims.org.id`), which refuses a token with `org: {}`. A default of `''` or `[]` is none: a rule with `neq`, `notIn` or `not` on such an argument refuses each call that leaves it out, and is named. A required argument that may be empty is not named, though such a rule refuses `''` and `[]`: add `.min(1)` to its schema, or `empty: true` in an `anyOf` to admit them.

An `input.*` condition answers a call that leaves a required argument out, or sends it in another type, with `AUTHORITY_DENIED`, before the input validation.

Unchanged: a condition with two values of a type its operator compares; `roles` and `permissions` whose claim is a list of texts, a text, empty or absent; guards, custom evaluators and relationship resolvers that answer, for a caller whose two lists can be read, also under `not`; a `null` or an empty text as the `value` of a condition whose path has a value; and a list, which has no arguments, still shows an entry whose condition on `input.*` leaves a value out (`neq`, `notIn`, `not`). Changed for such a `value`: a rule that asks for a `null` claim (`match: { 'claims.deleted_at': null }`) or for an empty text (`eq` with `''`) denies every caller, since the path has no value to compare. To change: start the server and go through the rules it names. Where a rule with `neq`, `notIn` or `not` is to admit a caller whose token lacks the claim, or a call that leaves an optional argument out, say so in an `anyOf` with `empty: true`; where a rule asks for no value, write `empty: true` alone, which also admits a token without the claim (in 1.x `match` with `null` asked for a claim that is there and `null`; no operator tells the two apart in 2.0, so go by another claim where that matters); where a caller without the claim is to be refused, put `empty: false` beside the condition, and the warning ends; where a call without an argument is to be refused, make the argument required (in the `inputSchema`, with a prompt's `required`, or as a path parameter). A list has no arguments, so `empty: false` or `exists: true` on `input.*` leaves the entry out of `tools/list`, as `eq` does, though a call with the argument still runs. A rule with `exists: true` on a claim that can be an empty text or list denies on that too, and is named only when it also uses `contains` on the claim: read such rules by hand, and say with `empty` what an empty one gets. Read each rule on a claim that only some tokens carry, such as `status` or `tenantId`, and each rule on `user.principalIssuer`, which the server's own users don't have. Where the claim is a list that can be empty, `empty: true` covers it too, or name it in `claimsMapping.roles` or `claimsMapping.permissions` and write the rule on `roles` or `permissions`. Write each `value` in the type the token and the arguments have: `5` for a number, `'5'` for a text. For a claim that is a list, use `contains`, and `not` around it to leave a value out, instead of `neq` or `notIn`. Where the provider gives roles as objects, map the path of a list of their names, or make one in a `claimsResolver`, which returns `[]` for a caller who has none.

**Before:**

```typescript
// Everyone but suspended accounts
authorities: {
  attributes: { conditions: [{ path: 'claims.status', op: 'neq', value: 'suspended' }] },
}
```

**After:**

```typescript
// Everyone but suspended accounts, and also a caller whose token has no `status`: absent, null, '' or []
authorities: {
  anyOf: [
    { attributes: { conditions: [{ path: 'claims.status', op: 'empty', value: true }] } },
    { attributes: { conditions: [{ path: 'claims.status', op: 'neq', value: 'suspended' }] } },
  ],
}

// match: { 'claims.deleted_at': null }, or eq '': only callers without a value, a token without the claim included
authorities: { attributes: { conditions: [{ path: 'claims.deleted_at', op: 'empty', value: true }] } }

// not: { attributes: { match: { 'input.region': 'eu' } } }: also a call that leaves `region` out
authorities: {
  anyOf: [
    { attributes: { conditions: [{ path: 'input.region', op: 'empty', value: true }] } },
    { not: { attributes: { match: { 'input.region': 'eu' } } } },
  ],
}
```

**Automatic fix:** no

## BC2-511: An initialize goes on with an anonymous session only while that session is open

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 an `initialize` that names the id of an anonymous session (public mode, or transparent mode with `allowAnonymous`) goes on with that session while it is open: the server it reaches holds it, or the session store does. For any other id, that of a session that ended, expired or was released, or that only the memory of a server held which has restarted since, the answer is a new session with a new id and a new anonymous subject, as BC2-151 says for a session its client ended. A legacy SSE stream (`GET /sse`) that names the id of a session that is not open is answered 404 in every auth mode, and its client opens one without an id. When the session store refuses to remove the record of a session that ended, the server doesn't go on with it either, warns, and removes the record once the store takes it.

Unchanged: an `initialize` or a stream without an id, an `initialize` that names a session bound to a token (with `mode: 'static'` too, an `initialize` with the same key goes on under the id it names, open or not), and a session kept in Redis, Upstash or SQLite, which goes on after a restart. To prepare: have the client read `mcp-session-id` from the answer to each `initialize`, as the official SDKs do.

**Before:**

```typescript
// The client keeps the id it had before
headers: { 'mcp-session-id': savedSessionId } // initialize, and every request after it
```

**After:**

```typescript
// The client goes on with the id of the answer
headers: { 'mcp-session-id': savedSessionId } // initialize
savedSessionId = answer.headers.get('mcp-session-id'); // every request after it
```

**Automatic fix:** no

## BC2-512: Legacy SSE streams count towards transport.sessions.maxSessions

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 `transport.sessions.maxSessions` (10,000 by default) counts the sessions of legacy SSE clients with those of Streamable HTTP. Each open `GET /sse` stream takes one place until it closes. A stream past the limit makes room as an `initialize` does (BC2-258), and is answered `503` (`SESSION_LIMIT_REACHED`) when no session can end for it; an `initialize` is answered the same way while the open streams fill the server. The stream of an anonymous session also ends with the public mode's `sessionTtl`, after which its messages are answered 404.

Unchanged: a server that stays below the limit, and one without legacy SSE (`transport.protocol`). To prepare: set `maxSessions` to the number of clients of both kinds that are connected at once, for each server process, or `false` for no limit.

**Before:**

```typescript
// Room for the Streamable HTTP sessions
transport: {
  sessions: {
    maxSessions: 1_000;
  }
}
```

**After:**

```typescript
// Room for the Streamable HTTP sessions and the open legacy SSE streams
transport: {
  sessions: {
    maxSessions: 3_000;
  }
}
```

**Automatic fix:** no

## BC2-514: A fetch handler and a Worker answer the hosts named in FRONTMCP_ALLOWED_HOSTS

**Package:** `@frontmcp/sdk`, `@frontmcp/edge` | **Category:** change | **Severity:** medium

In 2.0 `createFetchHandler()`, and with it a Worker, a Deno or Bun server and a route of a web framework, reads `FRONTMCP_ALLOWED_HOSTS` as the Node hosts do: with the variable set, and no `http.security.dnsRebindingProtection.allowedHosts`, it answers a request under one of the named hosts, and any other with 403 (`Invalid Host header`), health probes and OAuth endpoints included. A probe that calls the server by its IP address gets the 403 too. The list also takes the place of the loopback names for a local caller, `wrangler dev` too.

The variable is read from `process.env` when the handler is created. A Worker made with `createEdgeMcp()` or `frontmcp build --target cloudflare` has its `[vars]` there by then. For an entry of your own with `createDecoratedWorker()`, copy `env` into `process.env` before the first `fetch()`, and pass the same function as `bridgeEnv` for its Durable Objects.

Unchanged: a deployment without the variable, one with `allowedHosts`, and one with `dnsRebindingProtection: { enabled: false }`. To prepare: where the variable is set for a fetch handler, name every host it is reached under, preview and `workers.dev` addresses included, with the port when it is not 80 or 443, and add `localhost:<port>` for local development.

**Before:**

```bash
# The hosts of the Node server
FRONTMCP_ALLOWED_HOSTS=api.example.com
```

**After:**

```bash
# Every host the server is reached under, however it is mounted
FRONTMCP_ALLOWED_HOSTS=api.example.com,my-worker.example.workers.dev
```

**Automatic fix:** no

## BC2-515: The server's log lines show the start of a long text a request sent

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 the lines the server itself logs show a bounded part of what a request holds: up to 200 characters of a method, a request id, a header, a path, a tool, prompt or client name or a URI, up to 1,000 of an error's message, and up to 4,000 of an error's stack or of the data a widget logs with `ui/log` or `notifications/message`. A longer text ends with `… (N more characters)`, and a method or id that is an object or a list shows as `(object)` or `(list)`. The debug line of the request headers shows up to 100 headers and 4,000 characters of them, and says how many it leaves out.

Unchanged: the lines of usual requests, what a client is answered, what tools and plugins log with `this.logger`, and the records a `@LogTransport` gets for them. To prepare: a log alert or parser that reads a longer text out of these lines should match on its start, or on the `requestId` or `errorId` of the line.

**Before:**

```typescript
// 1.x: the request line holds the whole JSON-RPC method, Content-Type, Accept and path
// ▶ POST /mcp { bodyMethod: 'x/yyyy...' (all of it), accept: '...' }
```

**After:**

```typescript
// 2.0: up to 200 characters of each, and how many follow
// ▶ POST /mcp { bodyMethod: 'x/yyyy… (302 more characters)', accept: '...' }
```

**Automatic fix:** no

## BC2-513: A Worker with sessions counts a caller's requests over all its sessions

**Package:** `@frontmcp/edge`, `@frontmcp/sdk`, `@frontmcp/guard` | **Category:** change | **Severity:** medium

In 2.0 a Cloudflare Worker with `sessions` runs its `http:request` flow for every request of a session, as it did for the `initialize` that opens one (BC2-258), and then hands the request to the session's Durable Object. It verifies the caller and counts the request in `throttle.global` there, also in the production default of 600 requests a minute, so a caller has one limit over all the sessions it has open: a signed-in user, else the client's address. A request past the limit, or without a valid token, is answered by the Worker and does not reach the object. The object still verifies the caller, checks whose session it is, and counts the requests of its session.

The hooks of the `http:request` flow, its log lines and its metrics therefore run in the Worker as well as in the Durable Object for each request of a session. A hook that writes a record or calls another service does so in both. For a request in a session, the stages that come after `checkPersistentSessionOwner` in the plan's `execute` part, such as `handleWebFetch`, run in the object only.

Unchanged: Workers without `sessions`, tool limits, `globalConcurrency`, and a `partitionBy` of `'session'` or a function, which the object counts for the requests that reach it, and the Worker for those it refuses, such as one without a valid token. Without `throttle.storage` each isolate of the Worker counts on its own. To prepare: raise `throttle.global` when your clients use several sessions at once or share an address, and set `throttle.storage` to a Durable Object or D1 for one count over all isolates.

**Before:**

```typescript
// throttle.global was counted in the Durable Object of each session
throttle: { enabled: true, global: { maxRequests: 600, windowMs: 60_000, partitionBy: 'caller' } }
// a client with three sessions open: 600 requests a minute in each
```

**After:**

```typescript
// 2.0: the Worker counts it over the caller's sessions, on one store when throttle.storage names it
throttle: {
  enabled: true,
  global: { maxRequests: 1800, windowMs: 60_000, partitionBy: 'caller' }, // a client with three sessions
  storage: { type: 'cloudflare-durable-object' },
}
```

**Automatic fix:** no

## BC2-516: A request that names a legacy SSE session is answered on every path and method

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 a legacy SSE session is served at its two endpoints alone, `GET /sse` for its stream and `POST /message` for its messages. A `GET /sse` that names a session whose stream is open is answered `409` (`SESSION_STREAM_OPEN`). When the caller is signed in, another method on `/sse` or `/message` is answered `405` (`METHOD_NOT_ALLOWED`) with an `Allow` header, and any other path `404` (`SESSION_NOT_FOUND`). Each is a JSON-RPC error with the code `-32600`, and the session goes on.

Unchanged: `GET /sse` without a session id opens a session, `POST /message` takes its messages, and `DELETE` ends it. Streamable HTTP sessions are not concerned. To prepare: a client that lost its stream opens a new session with `GET /sse`, without the id of the earlier one.

**Before:**

```typescript
// GET /sse?sessionId=<a session whose stream is open>
// a client waited on it as on a stream
```

**After:**

```typescript
// GET /sse?sessionId=<a session whose stream is open>
// 409, data.code SESSION_STREAM_OPEN: open a new session with GET /sse, without an id
```

**Automatic fix:** no

## BC2-517: The input schemas of an OpenAPI document have a limit for all tools together

**Package:** `@frontmcp/adapter-openapi`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

The OpenAPI adapter makes a check of the arguments for each tool. In 2.0 it compiles an input that several tools have once, and what the inputs have in common once, so a server with many operations starts faster and needs less memory. The inputs of all tools together may have 250,000 parts, where a part is a schema, an object in one, or an item of a list such as `enum`, and an input that several tools have counts once. What is read again counts again: a closed object (`additionalProperties: false`) for each `$ref` to it that has other properties beside it, each name that such an object takes from the schemas beside it, and a schema of `additionalProperties` for each name in `required` that `properties` lacks. A name that is matched with `patternProperties` counts for each pattern. The branches of a union that has more than a hundredth of `maxCheckSteps` (8,000 by default), and the schemas that refer to it, count once more, as they are read to find whether it is too large for that limit. For a document with more, the start fails with a `SchemaPartsError` that names `generateOptions.maxTotalSchemaNodes`. After a poll that finds such a document, the tools stay as they were. The schemas of the operations in a skill bundle have a limit of their own, `maxSchemaParts` of the Skilled OpenAPI plugin: 250,000 parts for all operations together. What a schema writes counts before it is read, at least half a part for each schema, object and item of a list, equal to another or not. The checks that are made of it count where they are more, equal ones of one schema once, and so does what it repeats in this way. So schemas that write more than 500,000 parts are refused by default: an input with 6,400 written copies of a component of about 50 parts counts 169,601, and one with 12,800 is refused. The checks of one operation may have 40,000. A bundle with more is not applied, the log says why, and the bundle served stays in place. 200 operations of an ordinary API have 25,000 to 60,000 parts.

To change: nothing, unless the start names the limit. Then leave out the operations the server does not need, with `includeTags`, `includePaths` or `includeOperations` of `generateOptions`, or allow more parts with `generateOptions.maxTotalSchemaNodes`. It is also the limit for the size of all generated tools, it lowers both limits as well as it raises them, and it has to be a whole number up to 100,000,000: the adapter refuses any other value, `Infinity` included. A part takes up to 26 microseconds and 2.7 KB at startup. For a bundle, take operations out, or set `maxSchemaParts` of `SkilledOpenApiPlugin.init()` to a number up to 1,000,000.

**Before:**

```typescript
// A document whose inputs have 900,000 parts
OpenapiAdapter.init({
  name: 'cloud',
  baseUrl: 'https://api.example.com',
  url: 'https://api.example.com/openapi.json',
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'cloud',
  baseUrl: 'https://api.example.com',
  url: 'https://api.example.com/openapi.json',
  generateOptions: { includePaths: ['/projects/**'] },
  // or, for all operations: generateOptions: { maxTotalSchemaNodes: 10_000_000 }
});
```

**Automatic fix:** no

## BC2-518: With an empty baseUrl, an adapter calls only public servers, and with credentials only the origin of its document

**Package:** `@frontmcp/adapter-openapi` | **Category:** change | **Severity:** low

`baseUrl` says where the API is, and an empty text (`baseUrl: ''`) leaves the calls to the `servers` of the document. In 2.0 such an adapter sends what it adds to a request only to the origin of the document's own `url`: a credential (`staticAuth`, `authProviderMapper`, `securityResolver`, `passthroughCallerToken`, or one in the tool input), a header (`additionalHeaders`, `headersMapper`), and a value of `inputTransforms` or `bodyMapper`. When the document names a server of another origin, or was given as `spec` or as a file, the server does not start, and the error asks for a `baseUrl`. After a poll that finds such a document, the tools stay as they were. Without any of these options every server of the document is called, at a public address only. `loadOptions.refResolution` is for the documents that the adapter reads: its `allowInternalIPs` and `allowedHosts` say nothing of the servers, and a host in its `blockedHosts` gets no request. The default of a variable in a server URL is a text, so a `{name}` in it is not filled in, and the URL can have 65,536 characters.

To change: nothing where `baseUrl` is set. Otherwise set it to the address of the API. For an API at an address inside your network set it too, with or without credentials: a `baseUrl` may name any address.

**Before:**

```typescript
OpenapiAdapter.init({
  name: 'desk',
  spec, // servers: [{ url: 'https://api.example.com/v1' }]
  baseUrl: '',
  staticAuth: { jwt: process.env.DESK_TOKEN },
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'desk',
  spec,
  baseUrl: 'https://api.example.com/v1',
  staticAuth: { jwt: process.env.DESK_TOKEN },
});
```

**Automatic fix:** no

## BC2-519: An operationId that several operations have chooses none of them

**Package:** `@frontmcp/adapter-openapi`, `@frontmcp/skill-bundles` | **Category:** change | **Severity:** low

An `operationId` is unique in an OpenAPI document. When a document gives one to several operations, 2.0 takes none of them by that name: `generateOptions.includeOperations` of the OpenAPI adapter leaves all of them out, and a warning at startup names them, and `compileSkilledBundleFromOpenApi()` throws when a skill names the id. An operation that another filter (`includePaths`, `includeMethods`, `includeTags`, `filterFn`) leaves out does not count for `includeOperations`, nor does a deprecated one, which makes no tool by default; the same holds for a deprecated one in `compileSkilledBundleFromOpenApi()`. Without `includeOperations` each operation makes a tool, as before. The other changes of `compileSkilledBundleFromOpenApi()` are BC2-501 and BC2-521.

To change: nothing for a document whose ids are unique. Otherwise correct the document, give the operations ids of their own with an overlay (`loadOptions.overlays`), or choose the one you mean with a second filter.

**Before:**

```typescript
OpenapiAdapter.init({
  name: 'shop',
  baseUrl: 'https://api.example.com',
  spec, // GET /users and GET /people both have the operationId listUsers
  generateOptions: { includeOperations: ['listUsers'] },
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'shop',
  baseUrl: 'https://api.example.com',
  spec,
  generateOptions: { includeOperations: ['listUsers'], includePaths: ['/users'] },
});
```

**Automatic fix:** no

## BC2-520: What the aliases of a YAML file repeat has a limit

**Package:** `@frontmcp/utils`, `@frontmcp/sdk`, `@frontmcp/skill-bundles`, `@frontmcp/plugin-skilled-openapi`, `frontmcp` | **Category:** change | **Severity:** low

`loadYaml()` and `loadAllYaml()` of `@frontmcp/utils` throw when the parts of a document that YAML aliases (`*name`) repeat come to more than 500,000 values or 50,000,000 characters when each is written out. An object, a list, a text and a name count alike, from the second place they stand in. They read a Skilled OpenAPI bundle, the YAML file of the config plugin, an eval suite and `pnpm-workspace.yaml`. The new option `limitAliases: false` turns this off, for code that counts what it reads itself; it is an option of these two functions only. The front matter of a SKILL.md keeps its own limit of 1,000,000 characters. A Skilled OpenAPI bundle has the same limit in every form, also as an object that uses one part several times or as JSON that writes one text several times, and 50,000 values or 2,000,000 characters for one `inputSchema` or `outputSchema`; a bundle over it is not applied, and no option changes that. `compileSkilledBundleFromOpenApi()` writes each schema of the OpenAPI document out where it is used, and throws the same error for a bundle that would be over it. What one call of `load_skill` loads has 4,000,000 characters at most, and the call fails with `SKILL_TOO_LARGE` when it would have more. The answer holds it twice, as text and as structured content.

To change: nothing for a document without aliases, or with aliases of the usual size. Otherwise write a schema that repeats one part many times with `$defs` and `$ref`, split the file, or load fewer skills in one `load_skill` call. For a bundle that is compiled from an OpenAPI document, change the document: fewer uses of one component in the answer or the body of the operation that the error names, or shorter descriptions in it, since the compiler writes a `$ref` out.

**Before:**

```yaml
inputSchema:
  type: object
  properties:
    from: &address { type: object, properties: { street: { type: string } } }
    to: *address
```

**After:**

```yaml
inputSchema:
  type: object
  $defs:
    address: { type: object, properties: { street: { type: string } } }
  properties:
    from: { $ref: '#/$defs/address' }
    to: { $ref: '#/$defs/address' }
```

**Automatic fix:** no

## BC2-521: A bundle has no argument for a header that a client, a credential or a proxy sets

**Package:** `@frontmcp/skill-bundles`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

An entry of an operation's `mapper` with `type: 'header'` fills no header that the HTTP client, a credential or a proxy sets: `Host` and the others of the connection, `Accept`, `Content-Type`, `Cookie`, `Authorization` and `Proxy-Authorization`, `Forwarded` and `X-Forwarded-*`, `X-Real-IP` and the others that name the client, `X-HTTP-Method-Override`, `X-Original-URL` and the others that name another method or URL. A bundle with such an entry is not applied, and the error names the entry. `isReservedHeader()` of `@frontmcp/adapter-openapi` says whether a name is one of them. An entry with `security`, which is the place of a credential, stays as it is. `compileSkilledBundleFromOpenApi()` writes no such entry (its other changes are BC2-501 and BC2-519).

To change: nothing for a bundle that `compileSkilledBundleFromOpenApi()` of 2.0 builds. Build a bundle again that an earlier version compiled from a document with a header parameter that names the client, such as `X-Real-IP`: it has such an entry, so none of it is applied. In a bundle built otherwise, remove the entry and its input. The media type of a body belongs in the `serialization.contentType` of the body's entry, and a credential in the auth binding of the operation.

**Before:**

```typescript
mapper: [
  { inputKey: 'amount', type: 'body', key: 'amount' },
  { inputKey: 'mediaType', type: 'header', key: 'Content-Type' },
];
```

**After:**

```typescript
mapper: [
  {
    inputKey: 'amount',
    type: 'body',
    key: 'amount',
    serialization: { contentType: 'application/merge-patch+json' },
  },
];
```

**Automatic fix:** no

## BC2-522: Headers that name the client are no inputs, and path filters leave out unclear paths

**Package:** `@frontmcp/adapter-openapi` | **Category:** change | **Severity:** low

A header parameter of an OpenAPI document that a proxy sets is no input of the tool: beside `Forwarded` and `X-Forwarded-*` now also `X-Real-IP`, `X-Client-IP`, `X-Cluster-Client-IP`, `True-Client-IP`, `CF-Connecting-IP` and the others that `isReservedHeader()` knows, also when they are written with `_`. With `generateOptions.includePaths` or `excludePaths`, an operation makes no tool when a server can read its path as another one: a path with an encoded slash or backslash (`%2F`, `%5C`), a backslash, or an empty segment (`//`). A warning at startup names these paths. Every other path is compared as the document writes it, with its percent-escapes decoded and without its query and fragment: `/admin/`, `/admin;v=1` and `/Admin` are other paths than `/admin`, so `excludePaths: ['/admin']` leaves them in.

To change: when the API needs such a header, send it with `headersMapper` or `additionalHeaders`; an `inputTransforms` entry no longer fills it. For an operation with such a path, use `includeOperations`, `includeTags` or `filterFn` in place of the path filter. Where the document is not your own, choose what you want with `includePaths` or `includeOperations`, not what you don't.

**Before:**

```typescript
OpenapiAdapter.init({
  name: 'shop',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  inputTransforms: { global: [{ inputKey: 'X-Real-IP', inject: () => '203.0.113.7' }] },
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'shop',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  additionalHeaders: { 'X-Real-IP': '203.0.113.7' },
});
```

**Automatic fix:** no

## BC2-523: run_workflow in a web page ends after 8 seconds, its calls included

**Package:** `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

A script of `run_workflow` in a web page ends 8 seconds after its start, whatever it waits for, as on Node.js and Workers. The time its calls take counts, a call in progress does not go on, and the result is the error `Script execution timed out after 8000ms`. The plugin passes every limit of a script to `@enclave-vm` itself, and the README lists them under "Limits". Only a page changes: a server on Node.js, on a Worker or in a browser Web Worker keeps its limits.

To change: nothing for a script in a page that is done in 8 seconds. Otherwise run slow actions one at a time with `execute_action`, which has the time limit of its request only, or split the script.

**Before:**

```typescript
// In a page, two actions of 5 seconds each in one script
await server.callTool('run_workflow', {
  script: `const report = await callTool('buildReport', {});\nreturn await callTool('sendReport', { id: report.id });`,
});
```

**After:**

```typescript
const report = await server.callTool('execute_action', { actionId: 'buildReport', input: {} });
const { id } = report.structuredContent;
await server.callTool('execute_action', { actionId: 'sendReport', input: { id } });
```

**Automatic fix:** no

## BC2-524: CodeCall's sidecar has default limits of its own

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** medium

With `sidecar: { enabled: true }`, CodeCall gives its sandbox every limit of the sidecar itself, whatever version of the sandbox is installed. Where the server sets no value, these apply:

- **`sidecar.maxReferenceSize`: 4 MiB** for one string, and **`sidecar.maxTotalSize`: 16 MiB** for all strings of a script. A tool result over either fails its call with the code `TOOL_RESULT_NOT_STORED`.
- **`sidecar.maxResolvedSize`: 8 MiB** for what one tool call receives for the references in its arguments, and twice `maxTotalSize` for all calls of a script.
- **`sidecar.allowComposites`: `false`.** Joining a reference to another string (`doc + footer`) fails with `Cannot concatenate reference IDs`. With `true`, the tool receives the joined string.

A `maxReferenceSize` above `maxTotalSize`, or an `extractionThreshold` above `maxReferenceSize`, is refused when the plugin starts, so raise them together.

Nothing changes for a server that leaves the sidecar off, as it is by default. `sidecar.extractionThreshold`, the size from which a string stays outside the sandbox, is 1 MiB as before. The README of `@frontmcp/plugin-codecall` lists these options and the sandbox's other limits. To change: set the options your scripts need, no higher than they need them. For the limits a server that set nothing had in 1.15, set `maxReferenceSize` to 64 MiB, `maxTotalSize` to 256 MiB, `maxResolvedSize` to 128 MiB and `allowComposites` to `true`.

**Before:**

```typescript
// Scripts pass on files of 20 MB, and join a footer to a document
CodeCallPlugin.init({ sidecar: { enabled: true } });
```

**After:**

```typescript
CodeCallPlugin.init({
  sidecar: {
    enabled: true,
    maxReferenceSize: 20 * 1024 * 1024,
    maxTotalSize: 64 * 1024 * 1024,
    maxResolvedSize: 20 * 1024 * 1024,
    allowComposites: true,
  },
});
```

**Automatic fix:** no

## BC2-525: CodeCall on node-vm does not start with --unhandled-rejections=strict

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

With `vm.runtime: 'node-vm'`, the default, the CodeCall plugin refuses to start in a Node process that has `--unhandled-rejections=strict`, on its command line, in `NODE_OPTIONS`, or in the Node configuration file it was started with (`--experimental-config-file`). In that mode Node ends the process at a promise nobody awaits, one of a script included. The error is a `CodeCallVmRuntimeUnavailableError` (`CODECALL_VM_RUNTIME_UNAVAILABLE`) that names the flag.

Node's other modes work with both runtimes: `throw`, which Node uses without the flag, `warn`, `none` and `warn-with-error-code`. `vm.runtime: 'interpreter'` works in `strict` too. To change: take the flag away, or select the interpreter.

**Before:**

```bash
node --unhandled-rejections=strict dist/main.js
```

**After:**

```bash
node dist/main.js
```

**Automatic fix:** no

## BC2-526: A server accepts only tokens that name it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

The tokens that a server in public, local or remote mode issues name it since 1.15.5: `frontmcp_server` is its `info.name`. In 2.0 such a server accepts a token on MCP requests, on `/oauth/userinfo`, on `auth: 'bearer'` routes and, in local and remote mode, on the skills endpoints with `skillsConfig.auth: 'inherit'` only when the token names it. A token without the claim gets a 401 with `error="invalid_token"` and the text `Token does not name the server that issued it`.

What carries no claim: a token that FrontMCP 1.15.4 or older issued, and a token that code of your own signs with the server's `JWT_SECRET` or `signKey`. Tokens of 1.15.5 and later carry it, so an upgrade from those changes nothing, also while instances of both versions run.

From 1.15.4 or older, a client whose access token is refused renews it with its refresh token, which stays valid, and the new token names the server; one that has no refresh token signs in again. Access tokens live an hour, tokens of the anonymous grant a day (in public mode `sessionTtl`, an hour by default), so after that time none are left. While instances of both versions run, an instance of 1.15.4 or older can still issue a token that a 2.0 instance refuses. To upgrade without these refusals, run the latest 1.15.x on every instance for a day first.

For tokens that your own code signs, add `frontmcp_server` with the server's `info.name`. In tests, `test.use()` of `@frontmcp/testing` adds it to the tokens of `auth.createToken()`: it reads the name from `GET /health`, or takes `serverName` where health is off. A `TestTokenFactory` of your own that signs with `hmacSecret` takes the option `serverName`.

Unchanged: a server with `auth.local.issuer` (`auth.issuer` in public mode) accepts the tokens of that issuer without a look at the claim. That is the setting for servers that share tokens on purpose (BC2-211). It is also the way to go on accepting tokens without the claim, on a server that shares its key with no other. Transparent mode, which accepts the provider's tokens, does not read the claim, and neither do the skills endpoints with `auth: 'bearer'`, which take the tokens of `skillsConfig.jwt.issuer` (BC2-503).

**Before:**

```typescript
// 1.x: a token your own code signs with JWT_SECRET needs iss, aud and exp
new SignJWT({ sub: 'user-1', scope: 'openid' });
```

**After:**

```typescript
// 2.0: it also names the server it is for, by its info.name
new SignJWT({ sub: 'user-1', scope: 'openid', frontmcp_server: 'desk' });
```

**Automatic fix:** no

## BC2-527: A deny list refuses a request whose client address is not known

**Package:** `@frontmcp/guard` | **Category:** change | **Severity:** low

With a `throttle.ipFilter.denyList`, a request whose client address is not known, or is no IP address, gets a 403 on every route the filter covers. The server logs `request rejected by ipFilter` with the reason `unknown-address`. Without a deny list, `defaultAction` decides.

Which servers have such requests: one on the fetch handler whose own code calls the handler without the runtime's second argument, one mounted as a route handler of a web framework, and one that a tool of another server hands a `Request`. On Node.js, Workers, `Deno.serve(handler)` and `Bun.serve({ fetch: handler })` the address is known.

To change: hand the runtime's second argument on, or `{ remoteAddr: { hostname } }` with the address your framework names. Behind a proxy that writes `X-Forwarded-For`, set `ipFilter.trustProxy: true`, and the address comes from that header. Where neither is possible, take the deny list out and filter by address at the proxy.

Unchanged: a server on a Unix socket. Its clients are processes of the same machine and have no address, so no rule of a deny list names them, and `defaultAction` decides. A connection of a Unix socket that your own code hands to a server on a port (`server.emit('connection', socket)`) counts as one without an address, so a deny list refuses its requests. Servers over stdio have no IP filter.

On Node.js, a server on a port closes a TCP connection that has no address when the server accepts it, with or without an IP filter: its client has left before that. The first one is logged as `Closed a connection without a client address`. Connections that your own code hands to the server stay open. For code that uses `@frontmcp/guard` itself, `IpFilter.check()` and `GuardManager.checkIpFilter()` answer the same way, with the new `reason` `'unknown-address'`, and take `{ unixSocket: true }` as a second argument.

**Before:**

```typescript
// The wrapper keeps the runtime's second argument, which names the client, from the server
const handler = await FrontMcpInstance.createFetchHandler({
  ...config,
  throttle: { enabled: true, ipFilter: { denyList: ['203.0.113.0/24'] } },
});
Deno.serve((request) => handler(request));
```

**After:**

```typescript
// Hand the second argument on: Deno's info, Bun's server, a Worker's ctx and env
const handler = await FrontMcpInstance.createFetchHandler({
  ...config,
  throttle: { enabled: true, ipFilter: { denyList: ['203.0.113.0/24'] } },
});
Deno.serve((request, info) => handler(request, info));
```

**Automatic fix:** no

## BC2-528: Local and remote mode need a token storage with a conditional write

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Category:** change | **Severity:** low

A connect link connects one credential and takes five values, an "authorize this app" link and a client assertion work once, and so does the DPoP proof of a token request. In local and remote mode the server records each use in `auth.tokenStorage` with a conditional write (one that succeeds for one caller only), so it counts for all instances. A server whose token storage has no such write does not start: `The token storage has no conditional write, so used connect links, "authorize this app" links and client assertions cannot be recorded once for every instance`.

Of the storages of FrontMCP this is Cloudflare KV, on which nobody can sign in either, because an authorization code is redeemed with a conditional delete. Redis, Upstash, SQLite, Cloudflare D1 and Durable Objects have both, and so has the memory default. An adapter of your own (`tokenStorage: { adapter }`) needs `set()` with `ifNotExists: true`, or `setIfAbsent()`; it says that it has none by throwing `StorageNotSupportedError`. A `set()` that takes the option and writes every time looks like one that has it, so make sure yours answers for the first caller only.

To change: move `auth.tokenStorage` to one of these storages, or give your adapter the write. People sign in again after a move. A server of one instance, or one that accepts one use per instance, sets `auth.clientAssertions.allowPerInstanceReplay: true` instead: each instance then records what was used in its own memory, and one warning at the start says so. A server that sets `auth.assertionGrants.allowPerInstanceReplay: true` for this storage has accepted it already, and starts as before.

**Before:**

```typescript
// The token storage is on Cloudflare KV, which has no conditional write
auth: { mode: 'local', tokenStorage: { adapter: new CloudflareKvStorageAdapter() } },
```

**After:**

```typescript
// A Durable Object (or D1) has one, and every instance of the Worker shares it
auth: { mode: 'local', tokenStorage: { adapter: new CloudflareDurableObjectStorageAdapter() } },
```

**Automatic fix:** no

## BC2-529: A distributed server that takes signed requests, DPoP proofs or uploads needs a store

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A signed request to a webhook workflow, a webhook channel (`auth: { type: 'hmac' }`) or the events publish endpoint takes effect once, and so do a DPoP proof (`auth.dpop`) and an upload (`files`). The instances of a server remember them in a store they share. A server whose deployment mode is `distributed` (`frontmcp build --target distributed`, or `FRONTMCP_DEPLOYMENT_MODE=distributed`) runs as several instances, so it does not start when it takes any of these and has no such store: `the server has no store its instances share`. When its store can't write a key once, it answers the request with 503, and the log names the option below.

To change: set the top-level `redis` (Upstash too), which a distributed server also needs to hand sessions over. `jobs.store`, `events.store`, `idempotency.store` and a persistent `auth.tokenStorage` count too, and `sqlite` for the processes of one machine. The server can't tell whether its instances share that file: where each has a disk of its own, use one of the others. To accept that each instance remembers its own, so that one sent to two instances can take effect twice, set `idempotency: { allowPerInstanceReplay: true }`: the server then starts and logs one warning for each kind it takes.

Unchanged: servers in other deployment modes. A serverless or edge server without a store starts and logs the warning, and a single process remembers what it took.

**Before:**

```typescript
// Built with `frontmcp build --target distributed`, with a webhook workflow and no store
@FrontMcp({ info: { name: 'books', version: '1.0.0' }, apps: [BooksApp] })
```

**After:**

```typescript
// Every instance remembers what any of them took
@FrontMcp({
  info: { name: 'books', version: '1.0.0' },
  apps: [BooksApp],
  redis: { host: 'redis.internal', port: 6379 },
})
```

**Automatic fix:** no

## BC2-530: The CLI takes a version, a range or a dist-tag of plain letters

**Package:** `frontmcp` | **Category:** change | **Severity:** low

Where the CLI takes the version of a package from npm, it takes a semver version or range, or a dist-tag of letters, digits, `_`, `-`, `~` and dots, with no dot at its start. In 2.0 a range with a number after a wildcard, such as `1.x.5`, `^1.x.5` or `1.*.5`, and the names `node_modules` and `favicon.ico`, which npm has no package for, are not taken either. A tag with another character (`!`, `'`, `(`, `)` or `*`) is not taken, nor a tag or version that ends like an archive file (`1.0.tgz`, `beta.tar.gz`, `1.0.0-rc.tgz`). `frontmcp upgrade --to` ends with `is not a version, a version range or a dist-tag of frontmcp`, and `frontmcp install` with `Unsupported install source`. For such a version in the project's `package.json`, `frontmcp build` installs the default range of a runtime package, and leaves a runtime dependency out of a Vercel function with a warning.

Unchanged: versions, ranges, and tags such as `latest`, `next`, `beta.1` and `v1-lts`. To change: name the version itself, or a tag of these characters.

**Before:**

```bash
frontmcp upgrade --to 'next!'
```

**After:**

```bash
# The tag published again under a plain name: npm dist-tag add frontmcp@2.0.0 next
frontmcp upgrade --to next
```

**Automatic fix:** no

## BC2-531: A wildcard origin of a provider stands for public addresses

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

`origins` of a provider lists where `this.fetch()` sends its credential (BC2-010). In 2.0 an entry for every subdomain of a host, such as `https://*.example.com`, covers a host only when each address it resolves to is public. Loopback, private, link-local and carrier-grade NAT addresses need an exact origin as before, and now every other range that is not public does, such as `198.18.0.0/15`, which some proxies give the hosts behind them. Without one the request is refused with `CredentialOriginNotAllowedError`.

Unchanged: an entry that names the exact origin covers any address (`fetch.egress`, BC2-028, also applies). To change: list the exact origin of each host with such an address.

**Before:**

```typescript
// crm.corp.example resolves to an address of 198.18.0.0/15
authProvidersVault: { providers: [{ name: 'crm', scope: 'user', loading: 'lazy', factory, origins: ['https://*.corp.example'] }] },
```

**After:**

```typescript
authProvidersVault: { providers: [{ name: 'crm', scope: 'user', loading: 'lazy', factory, origins: ['https://crm.corp.example'] }] },
```

**Automatic fix:** no

## BC2-532: A ticket your own code signs names its server and endpoint

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Category:** change | **Severity:** low

An "authorize this app" link carries a ticket that names the server and the endpoint it is for. In 2.0 `/oauth/authorize` takes a ticket only when it names them. A ticket that code of your own makes with `signIncrementalAuthTicket()` and no `audience` leads to the ordinary sign-in, where the user signs in for the apps the link asks for, and the server logs `Incremental auth ticket does not name this server and endpoint`.

Unchanged: the links the server makes itself, which carry the audience. To change: pass `audience: incrementalTicketAudience(scope)`, which `@frontmcp/sdk` exports in 2.0.

**Before:**

```typescript
const ticket = signIncrementalAuthTicket({ sub, appId: 'billing' }, secret);
const url = authorization.getProgressiveAuthUrl('billing', baseUrl, ticket);
```

**After:**

```typescript
import { incrementalTicketAudience } from '@frontmcp/sdk';

const audience = incrementalTicketAudience(this.scope);
const ticket = signIncrementalAuthTicket({ sub, appId: 'billing', audience }, secret);
const url = authorization.getProgressiveAuthUrl('billing', baseUrl, ticket);
```

**Automatic fix:** no

## BC2-533: An app is granted by its own id only

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

With `incrementalAuth`, or an `authorization` your host passes to the server, a tool call needs the grant of the tool's app. In 2.0 the app counts as granted only when the grant holds its id. That goes for an app whose id is the name of a member that every JavaScript object has too (`constructor`, `toString`, `valueOf`, `hasOwnProperty` and the like): its tools ask for the grant as those of any other app do.

Unchanged: apps with other ids. To change: grant such an app like any other, or give it another id.

**Before:**

```typescript
@App({ id: 'constructor', name: 'Constructor' })
export class ConstructorApp {}
```

**After:**

```typescript
@App({ id: 'site-builder', name: 'Constructor' })
export class ConstructorApp {}
```

**Automatic fix:** no

## BC2-534: Three names are no CodeCall namespace

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

A CodeCall script calls a tool `billing.charge` as `billing.charge({ ... })` too. In 2.0 the names `hasOwnProperty`, `isPrototypeOf` and `propertyIsEnumerable` give no namespace, so a tool such as `hasOwnProperty.check` is called with `callTool()` only.

Unchanged: every other namespace a script could use. A tool with a name that no script can write as a method (`mail.then`, `toString.run`) is called with `callTool()`, and the other tools keep their namespaces.

**Before:**

```typescript
const answer = await hasOwnProperty.check({ key: 'name' });
```

**After:**

```typescript
const answer = await callTool('hasOwnProperty.check', { key: 'name' });
```

**Automatic fix:** no

## BC2-535: The check of a call's arguments has a limit of its work

**Package:** `@frontmcp/adapter-openapi, @frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

The OpenAPI adapter checks the arguments of a call against the operation's schema, and the Skilled OpenAPI plugin checks the input of an action and its answer. In 2.0 the work of a check is counted before it runs, in steps of about 0.1 microseconds: each part of a value takes at least one for every schema it is tried with. Above 800,000 steps the call is refused as one with wrong arguments and nothing is sent: `ids: too much work to check: it can take more than 800000 steps, ...`. The error names the argument that takes the most. A union (`anyOf` or `oneOf`) of constants alone is checked like one `enum`, whatever its size, where each is a text, a number, `true`, `false` or `null`. Each branch of another union counts about 41 steps, once for a value, so by default a union of more than about 19,500 branches is too large for any value. A warning at startup names the tool or the operation, the place of the union and `maxCheckSteps`, and the error of a call says that its schema has a union that is too large for the limit. The plugin checks an input again after it fills in defaults that can bring others, and all of these checks together take at most four times `maxCheckSteps`. The limit is the same for a value with many levels, which has a limit of its own: 500 levels, where each 25 properties that the schema of an object declares, after the first five, count as one level more, and so do each 4 unions in each other, 7 schemas of an `allOf` and 7 patterns of `patternProperties`. So objects of 30 properties can be in each other 250 times, of 55 properties 166 times and of 300 properties 39 times. A value above it is refused with `the value has too many levels`, whatever it has in it. An object whose schema declares more than 12,480 properties takes no value: put some of them into objects of their own, or describe equal ones with `additionalProperties` or `patternProperties`. A warning at startup names the tool or the operation and the place, and the error of a call says how many properties the schema declares. An answer above the limit fails the action after its request was made, and is left out. The error begins with `the request was sent, and the API answered it, but the answer was not checked`, so a client knows not to repeat an action that changes something.

Unchanged: 5,000 items against an `enum` or an `anyOf` of 50 constants, 5,000 rows of 10 fields, an object of 2,000 properties and a text of a megabyte are checked as before. To change: send fewer items at once, or raise the limit with `maxCheckSteps`, an option of the adapter and of the plugin, up to 10,000,000 (a check of about a second, in which nothing else of the process runs).

**Before:**

```typescript
OpenapiAdapter.init({
  name: 'desk',
  url: 'https://api.example.com/openapi.json',
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'desk',
  url: 'https://api.example.com/openapi.json',
  maxCheckSteps: 3_000_000, // for calls with very long lists
});
```

**Automatic fix:** no

## BC2-536: The token's email and name are the ones `authenticate()` returns

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

In 1.x the token of a sign-in with `auth.authenticate` has the `email` and `name` sent with the sign-in, and an `email` or `name` among the `claims` the verifier returns is dropped with a warning. In 2.0 the verifier names them: an `email` and a `name` among its `claims` are the token's, in `/oauth/userinfo` too. Where it returns no email, the one typed in the form's email field is in the token with `email_verified: false`, also when the claims say `email_verified: true`; where it returns no name, the typed one is. The fields of the form are the ones `login.fields` declares, or the email and name of the built-in form without it; a value of any other field reaches the verifier only. A `login.render` page without `login.fields` declares none. A typed email is one that nobody checked: the verifier of a form with an email field vouches for the account, not for that address, unless it returns it. So a tool or a client that reads `email` should read `email_verified` too (`this.auth.claims['email_verified']` in a tool), as `this.auth.user.email` is the typed one as well. Rules, `claimsMapping` and `auth.tenant` take no email with the mark (BC2-545). Unchanged: a sign-in without a verifier, whose email is always a typed one with `email_verified: false`, and the `sub`. To change: return the account's `email` and `name` among the `claims`, with `email_verified: true` where you checked that the address is theirs, and declare in `login.fields` the `email` and `name` inputs of a page of your own that the token should have.

**Before:**

```typescript
// 1.x: the email of the form's field is in the token
login: { fields: { email: { type: 'email' }, password: { type: 'password' } } },
authenticate: async ({ fields }) => {
  const account = await accounts.check(fields.email, fields.password);
  return account ? { ok: true, sub: account.id } : { ok: false, message: 'Wrong email or password' };
},
```

**After:**

```typescript
// 2.0: return the email and name of the account you verified
login: { fields: { email: { type: 'email' }, password: { type: 'password' } } },
authenticate: async ({ fields }) => {
  const account = await accounts.check(fields.email, fields.password);
  return account
    ? { ok: true, sub: account.id, claims: { email: account.email, email_verified: true, name: account.name } }
    : { ok: false, message: 'Wrong email or password' };
},

// A rule about the email asks for a verified one too: a typed email has email_verified: false
authorities: {
  attributes: {
    conditions: [
      { path: 'claims.email', op: 'endsWith', value: '@acme.com' },
      { path: 'claims.email_verified', op: 'eq', value: true },
    ],
  },
},
```

**Automatic fix:** no

## BC2-537: A custom `AuthorizationStore` is told which client presents a replaced refresh token

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

For code with an `AuthorizationStore` of its own. In 2.0 `revokeReusedRefreshToken` gets the client that presents the token too, and `reusedRefreshTokenFamily` takes it with the store's `RefreshTokenProof`. A refresh token now ends with a proof, a keyed hash, so a store knows the tokens it issued, and to which client, also once a token's record is gone: only such a token ends its family. The store has a new method too, `updatePendingAuthorization(record)`, which keeps a changed sign-in only while the store still has its record, and `deletePendingAuthorization(id)` returns a boolean: `true` from the one call that removed the record, else `false`. A sign-in gives its code only after `true`: with a store that returns nothing, each one ends with a `400` page. Unchanged: clients, which treat a refresh token as opaque text; the stores of `@frontmcp/auth`, which do this themselves; and a live refresh token issued before, which is refreshed as usual. A token of an earlier version, presented after it was replaced, ends its family while its record is kept. `replacedRefreshToken(record, proof)` gives the record to keep of a replaced token: that of an earlier version is kept until its grant ends. A `StorageAuthorizationStore` of your own without `keyHashSecret` proves its tokens with a random key of the process, and warns of it in production: a replaced token whose record is gone then ends its family only until that process stops. A server with `local` or `remote` auth passes its secret, and does not start in production without `JWT_SECRET`. To change: add the proof in `createRefreshTokenRecord`, with a secret that all instances share, pass the client on, add `updatePendingAuthorization`, and return from `deletePendingAuthorization` whether it removed the record.

**Before:**

```typescript
// 1.x
async revokeReusedRefreshToken(token: string) {
  const familyId = reusedRefreshTokenFamily(await this.find(token), token);
  if (familyId) await this.revokeRefreshTokenFamily(familyId);
}

async deletePendingAuthorization(id: string) {
  this.pending.delete(id);
}
```

**After:**

```typescript
// 2.0
private readonly tokenProof = new RefreshTokenProof(this.secret);

createRefreshTokenRecord(params: CreateRefreshTokenRecordParams) {
  const record = buildRefreshTokenRecord(params);
  return { ...record, token: this.tokenProof.addTo(record.token, record.clientId) };
}

async revokeReusedRefreshToken(token: string, clientId: string) {
  const familyId = reusedRefreshTokenFamily(await this.find(token), token, clientId, this.tokenProof);
  if (familyId) await this.revokeRefreshTokenFamily(familyId);
}

async updatePendingAuthorization(record: PendingAuthorizationRecord) {
  if (this.pending.has(record.id)) this.pending.set(record.id, record);
}

async deletePendingAuthorization(id: string) {
  return this.pending.delete(id);
}
```

**Automatic fix:** no

## BC2-538: A stream ends when its client does not read it, or reads very slowly

**Package:** `@frontmcp/sdk`, `@frontmcp/protocol` | **Category:** change | **Severity:** low

In 2.0 a server-sent stream ends when its client does not read it, or reads it very slowly. These are the limits of one stream, in `transport.sse`:

- `stallTimeoutMs`, 5 minutes: the longest time the client takes nothing of what waits for it. While more than `maxUnsentBytes` wait, it is 30 seconds, if that is less.
- `minBytesPerSecond`, 8 KiB: what the client takes at least, on average over each `stallTimeoutMs` in which something waits: 2.3 MiB in 5 minutes. So an answer of 16 MiB, the largest FrontMCP's own clients read by default, waits for at most about 35 minutes. A client that takes 20 KiB a second gets it in 14 minutes, and loses no stream for its speed.
- `maxUnsentBytes`, 4 MiB: what may wait behind the message being sent. Answers that are ready together may be more, and the client gets them all as long as it reads; the stream ends when one of them waits for 12 times `stallTimeoutMs` (an hour) to be within the 4 MiB, or more than 10,000 messages wait.

What the client takes is counted in pieces of up to 64 KiB, so a large message on a slow connection counts as read while it arrives. And this is the limit of all streams together, over the servers of one process:

- `maxUnsentBytesTotal`, 256 MiB (32 MiB on an edge runtime, such as a Cloudflare Worker): the bytes of every message that is not yet sent whole. Past it, streams end until the rest is within it: first those whose client took nothing for 10 seconds (an `events/stream` whose events the server holds back, because it cannot check the reader's access, counts among them only after `stallTimeoutMs`, or five minutes when that is `false`), then those of clients that take less than 16 KiB a second, then those with the most waiting for what their client took lately. A stream with more waiting than all of it ends too, so an answer larger than it is not sent as a stream. The limit is for all callers together: callers who read fast enough can hold all of it, and until they have taken enough, a new answer to another client can be refused, or its stream ended, though that client reads.

That goes for the legacy SSE stream, the `GET` and answer streams of Streamable HTTP, `subscriptions/listen`, and a request of MCP 2026-07-28 that reports its progress. A legacy SSE session ends with its stream, and its next message gets 404. Before that a request on it is answered 503 with `data.code: 'STREAM_NOT_READ'` and `Retry-After: 1`, and is not run: while more than 4 MiB wait for it, or its client took nothing for a second and 2 MiB wait for it, or half of the limit for all streams is used. A Streamable HTTP session goes on, and the client opens its stream again. `subscriptions/listen` ends with the `STREAM_NOT_READ` error, after which the client lists again. `events/stream` does not end for its size: past 4 MiB of published events, 1,000 waiting notifications or the limit for all streams it goes on behind a gap it tells of (`truncated: true`). A client that reads gets every answer of an event's `check()` whole, also one larger than `maxUnsentBytes`: the next is asked for once it has room. For a client that does not read, the stream keeps up to `maxUnsentBytes`, or one answer where that is larger, and asks for no other; what is published meanwhile has `maxUnsentBytes` of its own. `check()` may be asked again from the same cursor, so it must answer the same events for it. Keep the bytes of one answer bounded, by `maxEvents` and the size of its events, and well below `maxUnsentBytesTotal`. Unchanged while the limit for all streams is not reached: a client that reads its streams, faster than `minBytesPerSecond`, gets every answer, also several large ones that are ready together; only a further request of a legacy SSE session can get the 503 while they arrive, and is to be sent again.

To change: raise `maxUnsentBytesTotal` where many clients get large answers at once and the process has the memory, and lower it in a small container; lower `minBytesPerSecond` for clients on a very slow line; raise `stallTimeoutMs` where clients pause for longer. Each takes `false` for no limit.

**Before:**

```typescript
// 1.x: a stream keeps what its client has not read, for as long as the connection is open
```

**After:**

```typescript
// 2.0: the defaults; change them for your clients, or set one to false for no limit
transport: {
  sse: {
    maxUnsentBytes: 4 * 1024 * 1024,
    maxUnsentBytesTotal: 256 * 1024 * 1024,
    minBytesPerSecond: 8 * 1024,
    stallTimeoutMs: 5 * 60_000,
  },
}
```

**Automatic fix:** no

## BC2-539: An anonymous caller without a session is counted under its client IP

**Package:** `@frontmcp/guard`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

A request of MCP 2026-07-28 or stateless HTTP has no session. In 1.x a limit with `partitionBy: 'userId'` or `'session'` counts all such callers without a user in one counter, `anonymous`. In 2.0 each is counted under its client IP, as a session without a user is under `'userId'` (BC2-293), with the same address as `partitionBy: 'ip'`. Where the host knows no address, they share the one counter as before. Unchanged: signed-in users, sessions, the context a partition function gets, and a `throttle.global` with `unauthenticated: 'none'`. Behind a proxy, `FRONTMCP_TRUST_PROXY=1` gives each client its own IP. To change: add a limit with `partitionBy: 'global'` where the one counter was your cap on all anonymous calls.

**Before:**

```typescript
// 1.x: all anonymous callers without a session may call 10 times a minute, together
rateLimit: { maxRequests: 10, windowMs: 60_000, partitionBy: 'userId' }
```

**After:**

```typescript
// 2.0: each address may; one limit for everybody is 'global'
rateLimit: { maxRequests: 10, windowMs: 60_000, partitionBy: 'global' }
```

**Automatic fix:** no

## BC2-540: The texts of an event subscription have a maximum size

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 `events/subscribe`, `events/poll` and `events/stream` refuse (`-32602`) a cursor longer than 4096 characters (`events.subscriptions.maxCursorLength`) and arguments over 16 KiB as JSON, and `events/subscribe` a callback URL longer than 2048 characters. The callback URLs, arguments and cursors of one caller's webhook subscriptions take at most 1 MiB together (`events.subscriptions.maxBytesPerPrincipal`); past it a new one is answered `ResourceExhausted` with `limit: 'subscriptionBytes'`. Unchanged: subscriptions stored before the upgrade, and the cursors a webhook subscription itself goes on from. To change: have `check()` answer a short position, or raise `maxCursorLength`.

**Before:**

```typescript
// 1.x: a cursor of any length, for example the whole state of a check()
return { events, cursor: JSON.stringify(allSeenIds) };
```

**After:**

```typescript
// 2.0: a position, at most 4096 characters, or raise the limit
events: { subscriptions: { maxCursorLength: 20_000, maxBytesPerPrincipal: 4 * 1024 * 1024 } }
```

**Automatic fix:** no

## BC2-541: The definition of a workflow registered at runtime has a maximum size

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

With `jobs.allowDynamicRegistration: true`, callers register workflows with `register_workflow` and change them with `update_workflow`. In 2.0 both refuse a definition of more than 64 KiB as JSON, static step inputs included. A name (of the workflow, a step, a job or a tag) has at most 128 characters, a description 4096, and a workflow 50 tags; 100 steps are the maximum as before. Unchanged: workflows declared with `@Workflow`, and what `execute_workflow` and `execute_job` take as input. To change: pass large data to the run, or have the job read it.

**Before:**

```typescript
// 1.x: a step may carry any amount of static input
register_workflow({ name: 'import', steps: [{ id: 'load', jobName: 'load', input: { rows } }] });
```

**After:**

```typescript
// 2.0: name the data, and let the job read it
register_workflow({ name: 'import', steps: [{ id: 'load', jobName: 'load', input: { file: 'rows.csv' } }] });
```

**Automatic fix:** no

## BC2-542: A list of a remote MCP server has a maximum size

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A server with a remote app or a `.remote()` entry lists the remote's tools, resources, resource templates and prompts. In 2.0 each of these lists holds at most 10,000 entries (`transportOptions.maxListEntries`) and 16 MiB as JSON (`transportOptions.maxListBytes`), over all its pages. A longer one is refused with a warning that names the remote and the option, and what the remote listed before stays; at the first listing that is nothing. A value that is not a positive whole number stops the start. The client of a remote that speaks a protocol version before 2026-07-28 follows up to 1000 pages of a list, not 64. `McpStatelessClient` and `EventsClient` have the same limits (`listLimits` of `McpStatelessClient`), and fail past them with `LIST_TOO_LONG`. Unchanged: shorter lists, and those of the server's own entries. To change: raise the option for a remote that lists more.

**Before:**

```typescript
// 1.x: every page of a remote's tools, resources and prompts is kept
App.remote('https://catalog.example.com/mcp');
```

**After:**

```typescript
// 2.0: 10,000 entries and 16 MiB per list, or what you set
App.remote('https://catalog.example.com/mcp', {
  transportOptions: { maxListEntries: 50_000, maxListBytes: 64 * 1024 * 1024 },
});
```

**Automatic fix:** no

## BC2-543: A session keeps at most 64 KiB of what its client declares

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 an `initialize` is answered `-32602` with `data.code: 'CLIENT_DATA_TOO_LARGE'`, and opens no session, when its `clientInfo` and its capabilities, with every member MCP defines for them, take more than 64 KiB as JSON (`transport.sessions.maxClientDataBytes`); an id of the request that is a text counts too. That goes for every transport but the sessions of a Cloudflare Worker, which take at most 64,000 characters, whatever the option says, and answer `SESSION_DATA_TOO_LARGE`; `title`, `icons` and the other members of `clientInfo` now count there too. An `initialize` whose `protocolVersion` is no date is refused with HTTP 400 over Streamable HTTP, not 200, and its answer has no `Mcp-Session-Id`; the JSON-RPC error is the same. An `initialize` that fails for another reason leaves no session either. `getClientCapabilities()` and `getClientVersion()` of the MCP server object return the members MCP defines, as the handler of `initialize` gets them, without others the client sent. Unchanged: clients that declare less, and on a Node host capabilities of a name MCP does not define and such members of `clientInfo` (they are neither kept nor counted).

**Before:**

```typescript
// 1.x: a session keeps the capabilities of `initialize` at any size up to http.bodyLimit
```

**After:**

```typescript
// 2.0: the default; raise it for a client that declares more
const transport = { sessions: { maxClientDataBytes: 65_536 } };
```

**Automatic fix:** no

## BC2-544: The id of a request has at most 1,024 characters

**Package:** `@frontmcp/sdk`, `@frontmcp/protocol` | **Category:** change | **Severity:** low

The MCP schema says that the id of a request is a string or an integer, and gives a string no length. In 2.0 a message with an `id` of more than 1,024 characters is refused over HTTP, legacy SSE and stdio, on every revision: HTTP 400, `-32600`, `data.code: 'REQUEST_ID_TOO_LONG'`, with `id: null`. An `id` that is an object, a list or a boolean is refused the same way over HTTP and legacy SSE, with `data.code: 'INVALID_REQUEST'`, where 1.x answered `-32700`. Over Streamable HTTP, on the revisions before 2026-07-28, an `id` of `null` and a number that is not an integer (`1.5`) or not finite once parsed (`1e400`) are answered `-32700` as in 1.x, and a second `initialize` with one of them still resets the session it names. The server keeps an id until it has sent the answer, and no longer: also the one of `initialize`, and of a request its client cancelled. Unchanged: integers, which is what the MCP TypeScript SDK writes, and shorter texts.

**Before:**

```typescript
// 1.x: an id of any length is taken
const request = { jsonrpc: '2.0', id: longText, method: 'tools/list' };
```

**After:**

```typescript
// 2.0: a number, a UUID or a text of up to 1,024 characters
const request = { jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/list' };
```

**Automatic fix:** no

## BC2-545: An unverified email decides nothing about its user

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In 2.0 what the framework decides by the `email` of a token takes none that the token marks `email_verified: false`. A token has the mark when the user typed the address at the sign-in and `authenticate()` returned no email (BC2-536), and when the provider does not say `email_verified: true`, which some never do (BC2-261).

For such a token, `authorities.claimsMapping.userId: 'email'` gives no user id, so `user.sub` is the token's own `sub`, in rules, relationships and `this.auth.user.sub`. `roles`, `permissions` or `tenantId` mapped from `email` give none, and a rule on those roles or permissions denies, under `not` too. A condition on `claims.email` is undecided, so its rule denies, and a custom evaluator, guard or relationship resolver finds no `email` in the claims it is given. `auth.tenant` finds no tenant in it, by claim name or by function: with `auth.tenantRequired`, on by default, the token is refused. The token of an assertion grant keeps its tenant, as its entry lists the ones its provider may name.

Unchanged: a token without the mark, or with `email_verified: true`; `/oauth/userinfo`, `this.auth.user.email` and `this.auth.claims`, which show the address with its mark; and what an `authorities.claimsResolver` returns, which is taken as it is.

To keep a setup that maps the user from `email`: with `authenticate()`, return the address the verifier checked with `email_verified: true` among its `claims`, as below. With a provider, have it send `email_verified: true`. For one that never sends the claim, set `verifiesEmail: true` on its entry in `auth.providers` or `auth.assertionGrants.issuers`, or in `providerConfig` in remote mode: by it you state that this provider checks the addresses of its users. An `email_verified` that it does send still counts, and a typed address is never covered. Otherwise go by a claim the provider does vouch for, such as `sub`, or its tenant id for `auth.tenant`. Data kept for a user under the address is then found under the same address; without the change, it is looked for under `sub`.

**Before:**

```typescript
// 1.x: the address of the token is the user, whoever checked it
authorities: {
  claimsMapping: {
    userId: 'email';
  }
}
```

**After:**

```typescript
// 2.0: the verifier returns the address it checked
auth: {
  mode: 'local',
  authenticate: async ({ fields }) => {
    const user = await accounts.check(fields.email, fields.password);
    if (!user) return { ok: false, message: 'Wrong email or password' };
    return { ok: true, sub: user.id, claims: { email: user.email, email_verified: true } };
  },
},
authorities: { claimsMapping: { userId: 'email' } }
```

**Automatic fix:** no

## BC2-546: The URL of a skill's instructions reaches what `fetch.egress` allows

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 `instructions: { url }` of a skill is fetched under the rules of `this.fetch()`: a loopback, private, link-local or cloud metadata address is refused, for the URL itself and for each redirect, unless `fetch.egress` allows it. A refused skill is logged as `Failed to load skill <name>` with the reason, and has no instructions. Unchanged: URLs on public addresses, with their redirects, and skills with inline or file instructions. To change: list the host in `fetch.egress.allow`, or set `fetch.egress.allowPrivate`. Both apply to `this.fetch()` too.

**Before:**

```typescript
// 1.x: any address
@FrontMcp({
  apps: [DocsApp],
  skills: [skill({ name: 'runbook', description: 'On call', instructions: { url: 'http://docs.internal/runbook.md' } })],
})
```

**After:**

```typescript
// 2.0: name a host on a private network
@FrontMcp({
  apps: [DocsApp],
  skills: [skill({ name: 'runbook', description: 'On call', instructions: { url: 'http://docs.internal/runbook.md' } })],
  fetch: { egress: { allow: ['docs.internal'] } },
})
```

**Automatic fix:** no

## BC2-547: A subscribed resource URI has at most 4096 characters

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 `resources/subscribe` refuses a URI of more than 4096 characters with `INVALID_INPUT`, and a `subscriptions/listen` stream leaves it out of its acknowledgement. Unchanged: `resources/read` of such a URI, and subscriptions to shorter ones. To change: give a resource that clients follow a shorter URI, such as an id in place of the whole filter.

**Before:**

```typescript
// 1.x: a URI of any length
await client.subscribeResource(`reports://${longFilter}`);
```

**After:**

```typescript
// 2.0: at most 4096 characters
await client.subscribeResource(`reports://${filterId}`);
```

**Automatic fix:** no

## BC2-548: A webhook receiver's declared path covers what continues it at a slash

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

For the origin of a webhook callback that serves `/.well-known/mcp-webhook-receiver.json`. In 2.0 a path in `receivers` covers itself and the paths that continue it at a `/`, as an entry of `events.webhook.allowedCallbacks` does. A callback whose path only begins with the same characters is verified with the challenge, as one without a document. Unchanged: `/hooks` and `/hooks/` for a callback under `/hooks/`, and a receiver that answers the challenge. To change: list each path, or answer the challenge.

**Before:**

```typescript
// 1.x: also covers /hooks-orders and /hooks-billing
// https://app.example.com/.well-known/mcp-webhook-receiver.json
{ "receivers": ["/hooks"] }
```

**After:**

```typescript
// 2.0: name each path
// https://app.example.com/.well-known/mcp-webhook-receiver.json
{ "receivers": ["/hooks", "/hooks-orders", "/hooks-billing"] }
```

**Automatic fix:** no

## BC2-549: Transparent mode takes public keys only in `providerConfig.jwks`

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In 2.0 a transparent server does not start when a key in `auth.providerConfig.jwks` has a private member (`d`, `p`, `q`, `dp`, `dq`, `qi`, `k`, `priv`) or is symmetric (`kty: 'oct'`), as a local server does not with such a key in `local.jwks`. Tokens are checked with the public members alone, and those are what `/.well-known/jwks.json` lists. Unchanged: public keys, a key set from `jwksUri` or the provider, and the other modes. To change: list the public members of each key.

**Before:**

```typescript
// 1.x
auth: {
  mode: 'transparent',
  provider: 'https://idp.example.com',
  providerConfig: { jwks: { keys: [providerKeyPair] } },
}
```

**After:**

```typescript
// 2.0: the public key
const { kty, crv, x, y, kid, alg, use } = providerKeyPair;

auth: {
  mode: 'transparent',
  provider: 'https://idp.example.com',
  providerConfig: { jwks: { keys: [{ kty, crv, x, y, kid, alg, use }] } },
}
```

**Automatic fix:** no

## BC2-550: On Linux a browser of another user does not complete a sign-in

**Package:** `@frontmcp/auth`, `frontmcp` | **Category:** change | **Severity:** low

For `signInNative` of `@frontmcp/auth/native` and the `login` command of a built CLI. In 2.0 the listener on `127.0.0.1` refuses a browser that Linux shows as another user's than the one who runs the program: it answers 403 and a page that says so, and the sign-in goes on waiting. `signInNative` names it in the error of its timeout, and the `login` of a built CLI in the terminal. Root, the user who signed in to the machine (`/proc/self/loginuid`, so also after `su`) and the one who ran `sudo` count as the same user. Where the system does not tell users apart, every connection is answered as before: on macOS and Windows, where `/proc/net/tcp` cannot be read or does not hold the connection in five reads over 200 ms (a browser outside the Linux system, such as one of Windows with WSL's mirrored network, or in another network namespace), and for a program of root that does not know who signed in, such as one in a container. There the first request to the listener completes the sign-in. After each sign-in `login` prints the account and the server of the token it stored, on every platform, so that the user can compare them. The launcher changes too: on Linux `xdg-open` gets a URL of the listener, which sends one browser on to the authorization URL, and macOS gets the authorization URL through `osascript` instead of `open`. A second request for the URL of the listener gets 404 and ends the sign-in (`opened_elsewhere`), which has to be started again. Where a security tool blocks `osascript`, `signInNative` rejects with `browser_launch_failed`, and the `login` of a built CLI prints the URL to open. To change: run `login` with `--no-browser` and open the URL it prints in any browser of the machine. In your own program, show the URL in `openBrowser` and set `callbackFromAnyUser: true`, or run it as the user whose browser opens the page. An `openBrowser` of your own gets `openPage()` as its second argument, which opens the page as the default does.

**Before:**

```bash
# 1.x: the browser that xdg-open starts runs as another user of the machine
tasks-cli login
```

**After:**

```bash
# 2.0: open the URL it prints in that browser
tasks-cli login --no-browser
```

**Automatic fix:** no

## BC2-551: A refreshed token holds only the scopes that are allowed now

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

For a server in `local` or `remote` mode with persistent token storage. In 2.0 a refresh grants the scopes of the sign-in that `auth.allowedScopes` and the `scope` of the client (its registration, its `dcr.clients` entry or its client ID metadata document) allow at that time, so a scope that was taken out of either since leaves the token at the next refresh, and does not come back without a new sign-in. When none of the scopes of a sign-in is allowed any more, the refresh is refused with `invalid_grant` (400) and the grant ends: its refresh tokens stay refused, also when the scopes are allowed again later, and the client signs the user in again. A sign-in that was granted no scope refreshes as before. To change: before the upgrade, list in `allowedScopes` (unset, it holds the OpenID scopes), and in the client's `scope`, each scope that the tokens of earlier sign-ins need.

**Before:**

```typescript
// 1.x: a sign-in was granted `reports:read reports:write`; its refreshed tokens keep both
auth: { mode: 'local', allowedScopes: ['reports:read'] }
```

**After:**

```typescript
// 2.0: list every scope that earlier sign-ins go on with
auth: { mode: 'local', allowedScopes: ['reports:read', 'reports:write'] }
```

**Automatic fix:** no

## BC2-552: An encrypted SQLite value is bound to its row

**Package:** `@frontmcp/storage-sqlite` | **Category:** change | **Severity:** low

In 2.0 the stores of `@frontmcp/storage-sqlite` bind an encrypted value to its row: its table, its key and its expiry. A value in another row, or with an expiry that was changed by other means than the store, throws `SqliteDecryptionError`, and a kept event is left out of the replay. `expire()` throws it too. A value that a version before 2.0.0 wrote, the release candidates included, is bound to no row and does not open: BC2-559 says how to keep such values. Unchanged: files without `encryption`, and the secret. To change: update all processes that share an encrypted file together, as earlier versions do not read values that 2.0 wrote, and give `decryptValue()` the row where your own code reads the file.

**Before:**

```typescript
// 1.x: a value opens with the key alone
const { value } = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
decryptValue(deriveEncryptionKey(secret), value);
```

**After:**

```typescript
// 2.0: read it through the store
new SqliteKvStore({ path, encryption: { secret } }).get(key);

// or give the row it was read from
const { value, expires_at } = db.prepare('SELECT value, expires_at FROM kv WHERE key = ?').get(key);
decryptValue(deriveEncryptionKey(secret), value, ['kv', key, expires_at]);
```

**Automatic fix:** no

## BC2-553: A record of `EncryptedTypedStorage` is bound to its storage key

**Package:** `@frontmcp/utils`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In 2.0 `EncryptedTypedStorage` binds a record to the key it is stored under, with the prefix of the namespace. Under another key it reads as `null`, or throws `EncryptedStorageError` with `throwOnError`. The time to live is not part of the binding. A record that a version before 2.0.0 wrote, the release candidates included, is bound to no key and does not open: BC2-559 says how to keep such records. Unchanged: the encryption keys, key rotation and `clientBinding`. To change: move a record with `get()` and `set()`, not by copying it in the store or renaming its namespace, and update all processes that share the store together, as earlier versions do not read records that 2.0 wrote.

**Before:**

```typescript
// 1.x: a record could be renamed in the store
await storage.set('user:new', await storage.get('user:old'));
```

**After:**

```typescript
// 2.0: move the value
await secrets.set('user:new', await secrets.get('user:old'));
await secrets.delete('user:old');
```

**Automatic fix:** no

## BC2-554: `codecall.describe` counts every name of a call towards `maxDefinitions`

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

In 2.0 `codecall.describe` refuses a call with more than `maxDefinitions` (8 by default) names before it looks any up, whether they reach a tool or not. Only tools that were found counted before. A name has at most 512 characters, and a call at most 1000 names whatever `maxDefinitions` says. Unchanged: calls of up to `maxDefinitions` names, and `notFound` for those that reach no tool. To change: ask for the rest in another call, or raise `maxDefinitions`.

**Before:**

```typescript
// 1.x, maxDefinitions: 8: 8 tools, and any number of names that reach no tool
await callTool('codecall.describe', { toolNames: [...eightTools, 'no_such_tool'] });
```

**After:**

```typescript
// 2.0: at most 8 names
CodeCallPlugin.init({ maxDefinitions: 12 }); // to describe more in one call
```

**Automatic fix:** no

## BC2-555: An answer of the OpenAPI adapter does not repeat the server's credential

**Package:** `@frontmcp/adapter-openapi` | **Category:** change | **Severity:** low

In 2.0 the answer of an OpenAPI tool, its data and its error, has `[REDACTED]` where the API repeats a credential the server added to the request: one placed for a security scheme, or one that `additionalHeaders` or `headersMapper` set under a name of a credential (`authorization`, `cookie`, `x-api-key`, `x-...-token`). The replacement follows `postToolTransform`. The forms it is found in are those of BC2-560. Unchanged: answers without the credential, one shorter than 8 characters, other headers, and a credential that the arguments of the call carry. To change: where your client needs the credential itself, give it that by another way than the answer of a tool.

**Before:**

```typescript
// 1.x: the answer of an API that repeats the request's headers, as the API gave it
// { "headers": { "x-api-key": "<the server's key>" } }
```

**After:**

```typescript
// 2.0
// { "headers": { "x-api-key": "[REDACTED]" } }
```

**Automatic fix:** no

## BC2-556: The flow of protocol 2026-07-28 is named handle:mcp-20260728

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 the flow that handles requests of protocol 2026-07-28 is registered as `handle:mcp-20260728`. Up to 1.15 its name had the last four digits twice. Hooks declared with `FlowHooksOf('handle:mcp-202607280728')` and `scope.runFlow('handle:mcp-202607280728')` keep working, and a hook declared with the name of 2.0 runs as well. What changes is the name where the server writes it: `flow_name` in structured logs and `frontmcp.flow.name` in OTLP log records. `HookRegistry.getFlowHooks()`, and a hook record registered by hand, take the new name only. To change: use the new name in hooks, and in log queries and alerts that name the flow.

**Before:**

```typescript
// 1.15
const { Will } = FlowHooksOf('handle:mcp-202607280728');
```

**After:**

```typescript
// 2.0: the name before keeps working, and is deprecated
const { Will } = FlowHooksOf('handle:mcp-20260728');
```

**Automatic fix:** no

## BC2-557: The dashboard page loads from the hosts that cdn names only

**Package:** `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** low

In 2.0 the dashboard page has a `Content-Security-Policy`. Scripts come from the hosts of the `cdn` URLs, any file of them (with the default URLs, every package of esm.sh), and the page calls its own server only. With `cdn.entrypoint`, the page may also load data, styles, images and fonts from the host of the entrypoint and from the origins in the new option `cdn.origins`, which allows scripts too. An inline script that the page itself does not hold, and `eval()`, are refused. Each `cdn` value has to be an `https:` URL with the name of one host (`http:` for localhost only) or, for a library, a path of this server that starts with `/`, `./` or `../`; anything else, such as `//cdn.example.com/react.js`, a `data:` URL or a `*`, stops the start. The policy gets the origin of the URL only. The page does not check the content of the libraries: serve copies of your own where that matters. A policy set for the whole server no longer applies to this page. Unchanged: the page without `cdn.entrypoint`, with the default libraries or copies of them that load from their own host. To change: list the other hosts your UI, or a library, loads from in `cdn.origins`.

**Before:**

```typescript
// 1.x: a UI of your own loads from any host
DashboardPlugin.init({ cdn: { entrypoint: 'https://ui.example.com/dashboard.js' } });
```

**After:**

```typescript
// 2.0: list the other hosts it loads from
DashboardPlugin.init({
  cdn: { entrypoint: 'https://ui.example.com/dashboard.js', origins: ['https://api.example.com'] },
});
```

**Automatic fix:** no

## BC2-558: A feature flag adapter gets a hash of the session id

**Package:** `@frontmcp/plugin-feature-flags` | **Category:** change | **Severity:** low

In 2.0 the `sessionId` that an adapter gets is a keyed hash of the session's id, 32 hex digits. LaunchDarkly and Split.io use it as the key of a caller without a user, and Unleash gets it as `sessionId`. A percentage rollout over sessions puts each caller without a user in a new bucket once, at the upgrade, with `MCP_SESSION_SECRET` set, and at every start without it. A rule at the flag service that names a session by its id no longer matches it. The key comes from `MCP_SESSION_SECRET`: instances that share it give a session the same hash, a new secret gives new hashes, and without one each process has its own. Unchanged: callers with a user, who are still evaluated for the user in LaunchDarkly and Split.io, the key `anonymous` of a caller without a session, and the attributes. To change: target the value of `featureFlagSessionId(id)`, and set the same `MCP_SESSION_SECRET` on every instance.

**Before:**

```typescript
// 1.x: the adapter's context holds the session's id
async isEnabled(flagKey, context) {
  return context.sessionId === pilotSession;
}
```

**After:**

```typescript
// 2.0: it holds a keyed hash of the id
import { featureFlagSessionId } from '@frontmcp/plugin-feature-flags';

async isEnabled(flagKey, context) {
  return context.sessionId === featureFlagSessionId(pilotSession);
}
```

**Automatic fix:** no

## BC2-559: Encrypted values of earlier versions open after a start with `earlierValues: 'rewrite'` only

**Package:** `@frontmcp/storage-sqlite`, `@frontmcp/utils`, `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/plugin-remember` | **Category:** change | **Severity:** high

Versions before 2.0.0, the release candidates included, did not bind an encrypted value to the place it is stored in. In 2.0 such a value does not open, and the error or the log line names the option that keeps it: `earlierValues`. `'refuse'` is the default. `'rewrite'` binds the values to the place they are in. It cannot tell whether a value was written there: while it is on, a value of the earlier form is accepted wherever it is found, in a SQLite file at each start and whenever another store of the process opens the file, and elsewhere at each read. So set it for one start after the upgrade, and remove it then.

A SQLite file with `encryption.secret` takes `encryption.earlierValues`, wherever its options are given: `sqlite`, `transport.persistence.sqlite`, `tasks.sqlite`, `auth.tokenStorage.sqlite` and a storage of `type: 'sqlite'`. Each store rewrites all its values when it opens the file, and logs how many. Without it, sessions end and clients start new ones, kept events are not replayed, and running tasks and open questions are lost. A server whose elicitation secret is set no longer reads questions and answers that were stored without encryption either: those that are open when the secret is first set have to be asked again, and no option keeps them. An answer names its question in what is encrypted, so one that an instance of an earlier version hands to one of 2.0 through a shared store, or the other way round, does not count: update all instances at once, or ask again. What is kept for longer does not open until a start with `'rewrite'`, and nothing of it is deleted. With a storage of `type: 'sqlite'`, a read fails with an error that names the option: jobs, workflows, event subscriptions, approvals, materialized resources, idempotency records, result handles, CodeCall runs, cached results and your own keys.

With `auth.tokenStorage.sqlite` and no such start, clients behave as follows. An access token is served until it ends. Then the refresh at `/oauth/token` answers 500, and not `invalid_grant`, so a client may try again and not ask for a new sign-in. `/oauth/authorize` answers 400, "Unknown client_id", to a client that registered itself; one that registers and signs in again is served. `this.authProviders.get()` goes on as if nothing were kept: the provider's factory runs again, or the user is asked to connect the account again, and the new credential replaces the earlier one for good (the log line of the refused value says so; one of a further, named connection cannot be kept, as the user's list of connections does not open either). With `authProvidersVault.onStoreError: 'fail'` it fails with 503 instead. `this.credentials` fails the call.

The secrets of `this.secureStore` are bound to their names too. `auth.secureStore` with a `sqlite` or `redis` backing takes `encryption.earlierValues`, and binds a secret when it is read. Without it, a secret of an earlier version reads as missing, with one warning in the log, and a secret that is set again replaces it for good. Leave `'rewrite'` on until the secrets that must be kept were read.

Entries of the Remember plugin are bound to their keys, in every store it has. `RememberPlugin.init()` takes `encryption.earlierValues`: with `'rewrite'` the plugin goes over the store once when its memory is first used, binds every entry and logs how many. Without it, the log counts the entries of earlier versions by scope, until a start finds none and notes that in the store under `<keyPrefix>__bound__`. And in `user`, `tool` and `global` scope, which outlive a session, `get()`, `getEntry()` and `update()` of one throw `RememberEarlierEntryError`, which names the option, and so does the `set()` that would replace it. `knows()` and `list()` show its key. To give it up instead, call `forget()` and then `set()`. In `session` scope such an entry reads as missing and can be replaced, as it ends with the session; where a signed-in caller has no session, that scope is kept for the user and behaves like `user`. Quotas, retention and erasure find the entries either way.

`EncryptedTypedStorage` takes `earlierValues` too, and rewrites a record when it is read. It reads other records of earlier versions as `null`, or throws `EncryptedStorageError` with `throwOnError`. The framework itself keeps nothing in it.

Unchanged: files without `encryption`, and values that 2.0.0 wrote. To change: start once with `'rewrite'`, see the count in the log, then remove the option.

**Before:**

```typescript
// before 2.0.0: nothing to do
@FrontMcp({
  auth: {
    mode: 'local',
    tokenStorage: { sqlite: { path, encryption: { secret } } },
  },
})
```

**After:**

```typescript
// 2.0: the first start after the upgrade
@FrontMcp({
  auth: {
    mode: 'local',
    tokenStorage: { sqlite: { path, encryption: { secret, earlierValues: 'rewrite' } } },
  },
})

// after that start, without `earlierValues`
```

**Automatic fix:** no

## BC2-560: An answer of a Skilled OpenAPI action or a remote MCP server does not repeat the server's credential

**Package:** `@frontmcp/plugin-skilled-openapi`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

In 2.0 a successful answer has `[REDACTED]` where it repeats a credential its request was sent with, as an error has in 1.15: the answer of a Skilled OpenAPI action, to a caller, a workflow script and the audit log, and the answer of a tool, resource or prompt of a remote app, for the credential of its `remoteAuth`, the caller's own in `forward` mode too. In a `Basic` credential the password counts as well. It is the rule the OpenAPI adapter has for its answers (BC2-555). The credential is found as it is sent, without the scheme word before it (`Bearer`, `Token`, ...), and, in one with named parts such as `Token token="..."`, by the value of each part; written as it is, percent-encoded, or with JSON or HTML escapes, in texts, names and numbers. A number that holds one becomes a text. It is not found in another letter case, in base64 or hex, in bytes, or cut into two texts. With 8 or more backslashes in a row in the credential, a form that writes each of them with a backslash before it can be missed, or keep the last of them; as it is, the credential is found. Where an answer has `\ufffd` for some of the credential's characters outside ASCII and not for others, it is found while its length times 2 to the power of their number is at most 16,384, divided by the number of texts looked for together (4 for a `Basic` credential, its pair and its password among them); with `\ufffd` for all of them, or for none, it is always found. What a remote sends during a call, such as progress, log lines and questions, is passed on as it is. Unchanged: answers without the credential, one shorter than 8 characters, and a user name alone. To change: where your client or script needs the credential itself, give it that by another way than an answer.

**Before:**

```typescript
// 1.x: a successful answer that repeats the request's headers, as the service gave it
// { "headers": { "x-api-key": "<the server's key>" } }
```

**After:**

```typescript
// 2.0
// { "headers": { "x-api-key": "[REDACTED]" } }
```

**Automatic fix:** no
