---
name: execution-context
description: What ToolContext provides at runtime — this.get, this.fetch, this.notify, this.context.
---

# `ToolContext` runtime API

`ToolContext` extends `ExecutionContextBase`. Inside `execute()` you have access to:

## Methods

| Method                                                           | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execute(input: In): Promise<Out>`                               | The method you implement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `this.get(token)`                                                | Resolve a DI dependency. Throws `ProviderNotAvailableError` if not registered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `this.tryGet(token)`                                             | Resolve a DI dependency. Returns `undefined` if not registered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `this.fail(err)`                                                 | Abort execution, trigger the error flow. **Never returns** (throws `FlowControl.fail`, which a surrounding `try`/`catch` catches: rethrow a `FlowControl` there). Use for business-logic errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `this.respond(value)`                                            | Early-return with a value. Validates against `outputSchema`. **Never returns** (throws `FlowControl.respond`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `this.mark(stage)`                                               | Set the active execution stage for debugging / tracing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `this.fetch(input, init?)`                                       | HTTP fetch with context propagation (trace headers, etc.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `this.offload(moduleRef, args, options?)`                        | Run an exported function of another module in a worker thread, aborted with `this.signal`. See [`offload-cpu-work`](../../frontmcp-development/references/offload-cpu-work.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `this.callTool(name, args?)`                                     | Call another tool through its `tools:call-tool` flow. `name` is its name, or `app:name` / `app.name` (remote apps and the `-`/`_` alias included); a client's `tools/call` finds the same forms. Rejects when the tool fails, thrown or with `this.fail()`, or its flow refuses the call (`INVALID_INPUT`, `TOOL_NOT_FOUND`): with `CalledToolError` (`CALLED_TOOL_FAILED`; `cause` is that error, `innerCode` its code, `innerTool` the name called). Uncaught, the caller answers `CALLED_TOOL_FAILED`, naming the called tool and, when its error is public, why. A signal the client or user must handle (input required, credentials, a missing capability, task augmentation) passes through unwrapped: rethrow it. An `isError` result the tool answers is returned |
| `this.notify(message, level?)`                                   | Send a log-level notification to the client                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `this.progress(progress, total?, message?)`                      | Send a progress notification. Returns `Promise<boolean>` (false when no progress token in request)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `this.notifyResourceUpdated(uri)`                                | Tell subscribed clients a resource's contents changed (`notifications/resources/updated`), including 2026-07-28 `subscriptions/listen` streams                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `this.notifyResourceListChanged()`                               | Tell clients the resource list changed (`notifications/resources/list_changed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `this.elicit(message, schema)`                                   | Request interactive input from the user mid-execution. See [`elicitation.md`](./elicitation.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `this.isPlatform(os)` / `this.isRuntime(rt)` / `this.isEnv(env)` | Imperative platform checks (declarative form is `availableWhen` — see [`availability.md`](./availability.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

`this.callTool()` runs the called tool in the request of the tool that calls it, with that request's caller, token,
session and headers, also from code that runs late: a timer, or a listener that another request sets off. They stay as
they were in that request, also after the token expired or the session ended, so stop a timer or a listener that is no
longer wanted.

## Properties

| Property        | Type                  | Description                                                                                                                                                                |
| --------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `this.input`    | `In`                  | The validated input object (same value as the `input` parameter)                                                                                                           |
| `this.output`   | `Out \| undefined`    | The output value (available after `execute()` returns)                                                                                                                     |
| `this.metadata` | tool metadata         | Frozen view of the `@Tool({...})` config                                                                                                                                   |
| `this.scope`    | scope instance        | The current scope — DI lookups, child scopes                                                                                                                               |
| `this.context`  | `FrontMcpContext`     | Per-request context (see below)                                                                                                                                            |
| `this.auth`     | `FrontMcpAuthContext` | User identity & claims — `this.auth.user.sub`, `this.auth.claims['…']`, `hasRole()`, `hasPermission()`, `hasScope()`. Use this (not `this.context.authInfo`) for identity. |

## `this.context` (FrontMcpContext)

| Property            | Type                  | Description                                                                                                                                                                                                                                                               |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requestId`         | `string`              | Unique ID for this request                                                                                                                                                                                                                                                |
| `sessionId`         | `string`              | Session identifier (for stateful transports)                                                                                                                                                                                                                              |
| `verifiedSessionId` | `string \| undefined` | `sessionId` when the server verified that session; `undefined` for a stateless request (shared stateless id, or the per-request id of a request without `mcp-session-id`). Key per-session state on it and fall back to the authenticated principal                       |
| `scopeId`           | `string`              | Scope identifier (for multi-app servers)                                                                                                                                                                                                                                  |
| `authInfo`          | `AuthInfo`            | Raw validated access token — `token`, `clientId`, `scopes`, `expiresAt?` (the token's `exp`, in epoch seconds; milliseconds up to 1.11.2), `resource?`, `extra?`. For user identity / JWT claims use `this.auth` (`this.auth.user.sub`, `this.auth.claims['…']`) instead. |
| `traceContext`      | `TraceContext`        | Distributed-tracing context (propagated to `this.fetch` automatically)                                                                                                                                                                                                    |
| `timestamp`         | `number`              | Request start timestamp                                                                                                                                                                                                                                                   |
| `metadata`          | `RequestMetadata`     | Request headers, client IP, MCP client name/version                                                                                                                                                                                                                       |

## DI: `this.get` vs `this.tryGet`

```typescript
import { Token } from '@frontmcp/di';

interface UserService { findById(id: string): Promise<User | null>; }
const USER_SERVICE: Token<UserService> = Symbol('UserService');

async execute(input: { userId: string }) {
  // Throws ProviderNotAvailableError if USER_SERVICE isn't registered in scope
  const users = this.get(USER_SERVICE);

  // Returns undefined if not registered — for optional deps
  const cache = this.tryGet(CACHE);
  if (cache) {
    const cached = await cache.get(input.userId);
    if (cached) return cached;
  }

  const user = await users.findById(input.userId);
  if (!user) this.fail(new ResourceNotFoundError(`user:${input.userId}`));
  return user;
}
```

Use `this.get` (throws) when the tool genuinely requires the dependency. Use `this.tryGet` (returns undefined) when the tool degrades gracefully without it (e.g., optional cache, optional metrics emitter).

## HTTP: `this.fetch`

`this.fetch` is a thin wrapper around the standard `fetch` that propagates the request's `traceContext` so downstream services can stitch the call into the same trace.

It does **not** send the caller's MCP access token or the request's custom headers (`x-frontmcp-*` and those `http.forwardHeaders` keeps) anywhere unless the target origin is allow-listed in `@FrontMcp({ fetch: { forwardCallerTokenTo, forwardCustomHeadersTo } })` (both default to `[]`). The MCP spec forbids passing the client's token to upstream APIs; call third-party services with `credentials: { provider }` instead: it sends the headers that auth provider's credential resolves to (what `this.authProviders.headers(provider)` returns) and never the caller's token, and only to the `origins` the provider lists (a provider without `origins` is refused with `CREDENTIAL_ORIGIN_NOT_ALLOWED` since 2.0). An anonymous caller (empty token) sends no `Authorization` header even to an allow-listed origin. The old `autoInjectAuthHeaders` context option, which sent the token everywhere, is gone. The allow-list only controls what the SDK sends. Listing an origin does not make passing the caller's token through compliant. Only list endpoints that belong to this same MCP server and validate the token as issued for it. For every upstream API, use `credentials: { provider }` or a token issued for that API, for example through token exchange. A request that carries provider credentials or forwarded caller headers is sent with `redirect: 'manual'`, so a 3xx comes back to the tool instead of following to another origin; with an explicit `redirect: 'error'`, the redirect rejects the `fetch` instead.

```typescript
async execute(input: { url: string }) {
  const response = await this.fetch(input.url);
  if (!response.ok) {
    this.fail(new InternalMcpError(`upstream returned ${response.status}`));
  }
  return response.json();
}
```

It accepts the same arguments as standard `fetch`:

```typescript
this.fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(5_000),
});
```

### Egress: where `this.fetch` may connect (since 2.0)

`this.fetch` requests `http:` and `https:` URLs; a URL of another scheme (`data:`, `blob:`) is refused with `EgressDeniedError`. Decode a `data:` URL in the tool, or read it with the runtime's own `fetch`.

`this.fetch` refuses, with `EgressDeniedError` (`EGRESS_DENIED`), a loopback, private (RFC 1918, IPv6 unique local), carrier-grade NAT, link-local or cloud metadata destination, and the names `localhost`, `*.localhost` and the metadata service names. A host name is checked after DNS, every address of the answer, and on Node.js the connection goes to the addresses that were checked; each redirect hop is checked the same way. Set the rules in `@FrontMcp({ fetch: { egress } })`:

```typescript
@FrontMcp({
  fetch: {
    egress: {
      allow: ['orders.internal', '*.svc.cluster.local', '10.20.0.0/16'], // reached whatever their address, except a denied one
      deny: ['10.20.9.0/24'], // refused over allow and allowPrivate, also when an allowed host resolves to it
    },
  },
})
```

An entry is a host name, `*.` and a host name, an IP address or a CIDR range; startup refuses any other, such as a URL, a host with a port, a netmask or `10.20.*`. An IPv4 `deny` entry also names the IPv6 addresses that carry the address (NAT64 under `64:ff9b::/96`, 6to4); where your network has a NAT64 prefix of its own, list the range under it as well, such as `2001:db8:64::198.51.100.0/120`. `allowPrivate: true` opens loopback, private and carrier-grade NAT addresses; link-local and metadata addresses stay refused unless an `allow` entry names them. Behind a proxy dispatcher (`setGlobalDispatcher`, `NODE_USE_ENV_PROXY`) each hop is checked before it is sent and the connection resolves the name again. On Cloudflare Workers and other edge runtimes only the host rules and IP literals are checked (there is no DNS step), and in a browser only the first URL. For a hard guarantee set `strict: true`: a request whose connection cannot be pinned (a proxy dispatcher, a request's own `dispatcher`, an edge runtime or a browser) is then refused with `EGRESS_DENIED` before anything is sent, unless an `allow` entry names its host or it is an IP literal. A test that calls a local mock server through `this.fetch` needs `allowPrivate` or an `allow` entry.

The configured `requestTimeout` (30s by default) applies when you pass no `signal` in the options, and so does the `Request`'s own signal; a `signal` passed in the options replaces both. `this.fetch()` is also aborted with `this.signal`, so a cancelled or timed-out call stops its requests.

> Don't `try/catch` around the fetch and swallow errors — let infrastructure errors propagate to the framework. Only use `this.fail` for **business-logic** errors. See [`error-handling.md`](./error-handling.md).

## Notifications: `this.notify` + `this.progress`

```typescript
async execute(input: { items: string[] }) {
  this.mark('validation');
  // …
  this.mark('processing');
  for (let i = 0; i < input.items.length; i++) {
    await this.progress(i + 1, input.items.length, `Processing ${input.items[i]}`);
    await this.processItem(input.items[i]);
  }
  await this.notify(`Processed ${input.items.length} items`, 'info');
  this.mark('complete');
  return { processed: input.items.length };
}
```

- `this.notify(msg, level?)` — sends `notifications/message` to the client at any of the eight MCP levels (`debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert`, `emergency`), only once the client has asked for that level or a lower one (`logging/setLevel`, or `_meta["io.modelcontextprotocol/logLevel"]` under 2026-07-28). Always-best-effort: returns `false` when nothing was sent.
- `this.progress(n, total?, msg?)` — sends `notifications/progress` IF the request had a progress token. Returns `false` when no token was provided (so the call costs almost nothing if nobody's listening).
- Both go on the response stream of the `tools/call` request that runs the tool, so the client has them before the call's result. Up to 1.11.2, over a session, they went to the session's `GET` stream, which can deliver them after the result.
- `this.mark(stage)` — server-side breadcrumb, surfaced in logs / metrics / traces. No client notification.
- `this.notifyResourceUpdated(uri)` — sends `notifications/resources/updated` to every session subscribed to `uri` (via `resources/subscribe`) and to every MCP 2026-07-28 `subscriptions/listen` stream subscribed to it, as a resource's own `this.notifyUpdated()` does; no-op for non-subscribers. Call it when a tool mutates state that backs a `@Resource` so subscribers re-fetch.
- `this.notifyResourceListChanged()` — broadcasts `notifications/resources/list_changed` so clients re-run `resources/list`. Call it after a tool adds or removes resources at runtime.

```typescript
async execute(input: { id: string; title: string }) {
  await this.get(NOTES).save(input.id, input.title);
  this.notifyResourceUpdated(`notes://${input.id}`); // subscribers re-fetch this resource
  return { ok: true };
}
```

See [`18-tool-with-progress-and-notify`](../examples/18-tool-with-progress-and-notify.md).

## Early return: `this.respond`

Both `return value` and `this.respond(value)` validate against `outputSchema`. `this.respond` throws an internal `FlowControl.respond` and never returns — useful for early-exit branches:

```typescript
async execute(input: Input) {
  const cached = await this.tryGet(CACHE)?.get(input.key);
  if (cached) this.respond(cached);   // never returns; just for early exit

  const result = await this.compute(input);
  return result;
}
```

> `this.respond` doesn't bypass `outputSchema` — its argument is validated like a normal return value and sent as `content` and `structuredContent`. A complete `CallToolResult` (a `content` array) is sent as it is, as a returned one is. Up to 1.11.2 the argument was sent as the whole result: no `content` (a string was spread into `{"0":"C",…}`) and no `outputSchema` check.

## See also

- [`error-handling.md`](./error-handling.md)
- [`auth-providers.md`](./auth-providers.md) — `this.authProviders` (and `this.auth` for user identity / claims)
- [`elicitation.md`](./elicitation.md) — `this.elicit`
