---
name: configure-transport
description: Configure client transport protocols including SSE, Streamable HTTP, and stateless API modes
---

# Configuring Transport

Configure how clients connect to your FrontMCP server — SSE, Streamable HTTP, stateless API, or a combination.

## When to Use This Skill

### Must Use

- Setting up a new FrontMCP server and need to decide on a transport protocol (SSE, Streamable HTTP, or stateless)
- Deploying to serverless targets (Vercel, Lambda, Cloudflare) that require stateless transport mode
- Running multiple server instances behind a load balancer that require distributed sessions via Redis

### Recommended

- Migrating an existing server from legacy SSE to modern Streamable HTTP
- Enabling SSE event resumability so clients can reconnect after network interruptions
- Fine-tuning protocol flags beyond what the built-in presets provide

### Skip When

- You are configuring authentication or session tokens (use `configure-auth` instead)
- You need to set up plugin middleware without changing the transport layer (use `create-plugin` reference instead)

> **Decision:** Use this skill whenever you need to choose, combine, or customize the protocol(s) your MCP server exposes to clients.

## TransportOptionsInput

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  transport: {
    protocol: 'legacy', // preset or custom ProtocolConfig
    persistence: {
      // false to disable
      redis: { provider: 'redis', host: 'localhost', port: 6379 },
      defaultTtlMs: 3600000,
    },
    distributedMode: 'auto', // boolean | 'auto'
    sse: { heartbeatMs: 15_000 }, // keep-alive on open streams; 0 or false sends none; at most 2_147_483_647
    sessions: { idleTimeoutMs: 1_800_000, maxSessions: 10_000 }, // see Session Limits
    eventStore: {
      enabled: true,
      provider: 'redis', // 'memory' | 'redis' | 'sqlite'
      maxEvents: 10000,
      ttlMs: 300000,
    },
  },
})
class Server {}
```

## Client Platform Detection

FrontMCP names the platform of each client from the `clientInfo` it sends at `initialize` (MCP 2026-07-28 clients send it with each request). The platform picks how tool UI is served, and is the `client` label of the answer-cost counters on `/metrics`.

| Platform                               | Detected from `clientInfo.name`                                           |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `codex`                                | contains `codex` (OpenAI Codex sends `codex-mcp-client`)                  |
| `claude-code`                          | contains `claude-code` or `claude code` (Claude Code sends `claude-code`) |
| `openai`                               | contains `chatgpt`, `openai` or `gpt`                                     |
| `claude`                               | contains `claude` or `anthropic`                                          |
| `gemini`, `cursor`, `continue`, `cody` | the product name                                                          |
| `ext-apps`                             | any client that declares the MCP Apps extension                           |
| `generic-mcp`                          | contains `mcp`                                                            |
| `unknown`                              | anything else                                                             |

`transport.platformDetection.mappings` maps other names first (`{ pattern: 'acme-agent', platform: 'generic-mcp' }`), and `customOnly: true` turns the name guessing off. To change what a client receives (text or `structuredContent`, resource annotations, skills instructions), match its name with a `clients` profile: see `configure-client-profiles`.

## Protocol Presets

Choose a preset that matches your deployment:

| Preset               | SSE | Streamable HTTP | JSON | Stateless | Legacy SSE | Strict Session |
| -------------------- | --- | --------------- | ---- | --------- | ---------- | -------------- |
| `'legacy'` (default) | Yes | Yes             | No   | No        | Yes        | Yes            |
| `'modern'`           | Yes | Yes             | No   | No        | No         | Yes            |
| `'stateless-api'`    | No  | No              | No   | Yes       | No         | No             |
| `'full'`             | Yes | Yes             | Yes  | Yes       | Yes        | No             |

### When to Use Each

- **`'legacy'`** — Default. Maximum compatibility with all MCP clients (Claude Desktop, etc.). Best for Node.js deployments.
- **`'modern'`** — Drop legacy SSE support. Use when all clients support modern MCP protocol.
- **`'stateless-api'`** — No sessions, pure request/response. Use for **Vercel**, **Lambda**, and other serverless targets. Each request is served on an MCP server of its own, dropped once it is answered: its answer, logs and progress go only to that request, and the answer carries no `Mcp-Session-Id`, so a production server needs no `MCP_SESSION_SECRET`. A task started over it belongs to the signed-in caller (issuer, tenant and subject), who reads it in a later request; an anonymous caller starts none. Up to 1.15.8 the stateless requests of a token (and all anonymous ones) shared one server and one session id, `__stateless__`.
- **`'full'`** — All protocols enabled. Use for development or when you need every transport option.

### Custom Protocol Config

Override individual protocol flags:

```typescript
transport: {
  protocol: {
    sse: true,              // SSE listener endpoint
    streamable: true,       // Streamable HTTP POST
    json: false,            // JSON-only responses (no streaming)
    stateless: false,       // Stateless HTTP (no sessions)
    legacy: false,          // Legacy SSE transport
    strictSession: true,    // Require session ID for streamable HTTP
  },
}
```

## Distributed Sessions

For multi-instance deployments (load balanced), enable persistence with Redis:

```typescript
transport: {
  distributedMode: true,
  persistence: {
    redis: { provider: 'redis', host: 'redis.internal', port: 6379 },
    defaultTtlMs: 3600000,  // 1 hour session TTL
    sessionCheckTimeoutMs: 500, // default; how long a request waits for the store to confirm a session held in memory
  },
}
```

- `sessionCheckTimeoutMs` (default `500`) bounds the per-request check an instance makes before it serves a session it holds in memory (the stored record still exists; in distributed mode, after a heartbeat gap, this node still owns it). A store that accepts the connection but doesn't answer (paused Redis, network partition) no longer holds the request open: the session is served from memory, `Could not confirm the session is still stored — serving it here` is logged with `The session store did not answer within 500 ms`, and the next request checks again

- `distributedMode: 'auto'` — auto-detect based on whether Redis is configured
- `distributedMode: true` — force distributed mode (requires Redis)
- `distributedMode: false` — single-instance mode (in-memory sessions)
- `providerCaching` — keep `CONTEXT`-scoped provider instances for a verified session across its requests (default `true`, `false` in distributed mode); `false` builds them once per request. It applies to the providers of the server and of every app, plugin and agent

## Event Store (SSE Resumability)

Enable event store so clients can resume SSE connections after disconnects:

```typescript
transport: {
  eventStore: {
    enabled: true,
    provider: 'redis',       // 'memory' | 'redis' | 'sqlite'
    maxEvents: 10000,        // max events to store
    ttlMs: 300000,           // 5 minute TTL
    redis: { provider: 'redis', host: 'localhost' },
  },
}
```

**Auto-enabled in distributed mode.** A distributed deployment with Redis configured turns the event store on without an explicit `eventStore` block, so the notes below apply there too.

**Requires 1.7.2 or later.** Before 1.7.2 (GHSA-84j6-jc92-77jm) one store instance was shared by every session with no ownership check on replay, and the upstream transport writes every session's standalone SSE stream under the constant id `_GET_stream` with sequential event numbers — so a client sending `Last-Event-ID: _GET_stream:1` was replayed other sessions' server-to-client messages (tool results, resource contents, notifications). On 1.7.1 or earlier, do not enable the event store on a multi-tenant deployment.

From 1.7.2 each session gets a view over the shared store scoped to its own session id: an event id belonging to another session replays nothing.

Sessions and stored events go on across an update of the server: on a shared store, a client resumes its stream on the new release, after a rollback, and on instances of two releases side by side. With the default `keyPrefix`, 1.x (and 2.0 up to rc.2) and 2.0 keep their sessions under different keys: a client opens a new session after an update from 1.x, and after a rollback to it. This holds for the server's own transports: a transport that your code builds stores its events under the names that the MCP SDK gives its streams, and those can change with an update.

Code that builds its own transport can import the stores and transports: `createEventStore`, `MemoryEventStore`, `RedisEventStore`, `RecreateableStreamableHTTPServerTransport`, `RecreateableSSEServerTransport` and `SSEServerTransport` come from `@frontmcp/sdk`, and from `@frontmcp/sdk/transport`, which re-exports them from the root entry. Up to 1.10 neither loaded them at runtime: the root did not export them, and the subpath shipped type declarations only (`MODULE_NOT_FOUND` under `require`, `ERR_MODULE_NOT_FOUND` under `import`).

## Stream Keep-alive

An open MCP stream sends an SSE comment while it has nothing else to send, so a proxy's idle timeout doesn't cut a long tool call that sends no progress: `: keep-alive` after `transport.sse.heartbeatMs` without a write, or, on the Streamable HTTP streams, `: keepalive` every `heartbeatMs`. Cloudflare (Tunnel or proxied DNS) closes after 100 seconds without a byte and answers `524`; load balancers often close after 60. SSE readers ignore comments, and a comment is only written between two events.

```typescript
transport: {
  sse: { heartbeatMs: 20_000 }, // default 15_000; 0 or false sends none; at most 2_147_483_647 (about 24.8 days)
}
```

It covers the Streamable HTTP `POST` response stream and the standalone `GET` stream, the legacy SSE stream (`GET /sse`), and the 2026-07-28 request stream (a call that sent `progressToken` or `logLevel`) and `subscriptions/listen` stream, on Node and on Cloudflare Workers.

- **Since 1.13.2.** Before it, the 2026-07-28 request stream and the legacy SSE stream sent nothing between events. The Streamable HTTP streams already sent `: keepalive` every 15 s, fixed.
- A 2026-07-28 call that opted into no notifications is answered with one JSON object, so it has no stream to keep alive. For a long call behind a proxy, send a `progressToken`.
- An interval above 2,147,483,647 ms, the longest delay a timer keeps (about 24.8 days), is refused when the config is read: Node would run it every millisecond.
- `events/stream` keeps its own heartbeat: `events.push.heartbeatMs`.

## Session Limits

A session, of a Streamable HTTP or a legacy SSE client, holds a transport and an MCP server in the memory of the
process that serves it.
`transport.sessions` bounds how long and how many:

```typescript
transport: {
  sessions: {
    idleTimeoutMs: 30 * 60 * 1000, // default; 0 or false turns idle release off
    maxSessions: 10_000, // default; 0 or false sets no limit
    maxClientDataBytes: 65_536, // default
  },
}
```

- A session with no request and no open request or `GET` stream for `idleTimeoutMs`, counted from its last
  request or the close of its last stream, is released. Its next
  request gets `404`, on which an MCP client initializes a new session. A session that listens on its `GET`
  stream, or runs a long tool call, is never idle.
- A public-mode session is released when its `auth.sessionTtl` ends, as its id stops resuming it then.
- A session keeps at most `maxClientDataBytes` of what its client declares in `initialize`, as JSON: its `clientInfo` and
  its capabilities, with every member. An `initialize` with more is answered `-32602`
  (`data.code: 'CLIENT_DATA_TOO_LARGE'`). A Durable Object session takes at most 64,000 characters instead, whatever
  this option says (`data.code: 'SESSION_DATA_TOO_LARGE'`).
- An `initialize` the server refuses, or that fails, keeps no session.
- A legacy SSE session lasts as long as its `GET /sse` stream and counts towards `maxSessions` like any other (since
  2.0). Opening a stream past the limit follows the rules below, and is answered `503` where an `initialize` is.
- A new session past `maxSessions` releases one of the caller who holds the most sessions, or of the caller who opens
  it when they hold as many: the one unused the longest. A signed-in user is one caller (per tenant, with
  `auth.tenant`), with every token and client of theirs; everyone else is one caller together. When all of those
  sessions have a request or stream open, one of them is released if that caller holds at least two more, otherwise an
  unused one of the caller who opens the new session, and with neither the `initialize` is answered `503`
  (`SESSION_LIMIT_REACHED`). Before 2.0 it was the session unused the longest of all callers.
- The limit is per server (scope) and per process; sessions are looked over at least once a minute and when a
  session opens. **Since 1.14**; up to 1.13 a session stayed until the client sent `DELETE` or closed its SSE
  stream. `{ idleTimeoutMs: false, maxSessions: false }` turns idle and capacity release off; a public-mode
  session is still released when its `auth.sessionTtl` ends.
- On a Cloudflare Worker with `sessions`, `idleTimeoutMs` holds too: the Durable Object of an idle session deletes
  what it keeps, at the latest after one and a half times the timeout. `maxSessions` holds for Node servers. On a
  Worker the idle timeout empties what is left, and `throttle.global` or a rate limiting rule at Cloudflare slows
  down a caller who opens many sessions. A `DELETE` that is answered `503` (`SESSION_STORAGE_UNAVAILABLE`) deleted
  nothing and can be sent again; until then the session may go on after a restart. **Since 2.0**.

A JSON-RPC request other than `initialize` that carries no `Mcp-Session-Id`, on a server that needs one, is
answered HTTP `400` with the JSON-RPC error `-32600` (`Session not initialized`, `data.code:
SESSION_NOT_INITIALIZED`), as the MCP spec says a server SHOULD. `transport: { sessions: { missingSessionStatus:
200 } }` keeps the 1.x status; the body is the same either way. **Since 2.0**; 1.x answered `200` by default.

A request naming a session the server does not hold (unknown, ended by a `DELETE`, expired, or another caller's) is
answered HTTP `404` with `-32600` and `data.code: SESSION_NOT_FOUND`, so the client starts a new session.

### Refusals on the MCP endpoint

Every refusal on the MCP endpoint (`<entryPath>`, `/sse`, `/message`) is a JSON-RPC error envelope, `{ "jsonrpc":
"2.0", "id": <the request's id, or null when its body did not parse>, "error": { "code", "message", "data": {
"code", "errorId", "timestamp", ... } } }`, built by the same error contract as every other answer: an internal error
is masked in production and logged once with its `errorId`. `data.code` is the field to read. OAuth endpoints keep
RFC 6749 `{ error, error_description }`, and health and custom `http.routes` keep their own formats.

| Refusal                                                       | HTTP                         | `error.code` | `data.code`                            |
| ------------------------------------------------------------- | ---------------------------- | ------------ | -------------------------------------- |
| No token, or a token the server does not accept               | 401 + `WWW-Authenticate`     | `-32001`     | `UNAUTHORIZED`                         |
| A token without the scopes the server requires                | 403 + `WWW-Authenticate`     | `-32003`     | `INSUFFICIENT_SCOPE`                   |
| `throttle.ipFilter` rejects the caller                        | 403                          | `-32003`     | `IP_REJECTED`                          |
| A `POST` whose `Content-Type` is not `application/json`       | 415                          | `-32600`     | `UNSUPPORTED_MEDIA_TYPE`               |
| `throttle.global` exceeded                                    | 429 + `Retry-After`          | `-32603`     | `RATE_LIMIT_EXCEEDED` (`retryAfterMs`) |
| No session id on a request other than `initialize`            | 400 (`missingSessionStatus`) | `-32600`     | `SESSION_NOT_INITIALIZED`              |
| A session the server does not hold (`POST`, `GET`, `DELETE`)  | 404                          | `-32600`     | `SESSION_NOT_FOUND`                    |
| `GET` / `DELETE` under protocol 2026-07-28                    | 405 + `Allow: POST`          | `-32600`     | `METHOD_NOT_ALLOWED`                   |
| Another method on `/sse` (`GET`) or `/message` (`POST`)       | 405 + `Allow`                | `-32600`     | `METHOD_NOT_ALLOWED`                   |
| `GET /sse` naming a session whose stream is open              | 409                          | `-32600`     | `SESSION_STREAM_OPEN`                  |
| Session owner unreachable (distributed)                       | 503 + `Retry-After`          | `-32603`     | `SESSION_OWNER_UNREACHABLE`            |
| Rate-limit store unreachable                                  | 503 + `Retry-After`          | `-32603`     | `GUARD_STORAGE_UNAVAILABLE`            |
| `DELETE` not confirmed by every instance                      | 503 + `Retry-After`          | `-32603`     | `SESSION_END_UNCONFIRMED`              |
| `DELETE` while the session store was not reached yet          | 503 + `Retry-After`          | `-32603`     | `SESSION_END_UNCONFIRMED`              |
| More client data than a session on a Worker keeps             | 400                          | `-32600`     | `SESSION_DATA_TOO_LARGE`               |
| The storage of a session on a Worker failed                   | 503                          | `-32603`     | `SESSION_STORAGE_UNAVAILABLE`          |
| A message whose `id` is an object, a list or a boolean        | 400                          | `-32600`     | `INVALID_REQUEST`                      |
| A message whose `id` has more than 1,024 characters           | 400                          | `-32600`     | `REQUEST_ID_TOO_LONG`                  |
| A body that is an array of messages (one message per request) | 400                          | `-32600`     | `INVALID_REQUEST`                      |
| Any other error out of the request                            | its status, else 500         | its class's  | its class's (`SERVER_ERROR`)           |

Up to 1.x the global rate limit answered `-32029`, an IP refusal and an unknown session `-32001`, and a `DELETE` of
an ended or foreign session, a `PublicMcpError` thrown out of the request and any other error answered `text/plain`
or `{ "error": message }` (see BC2-020, BC2-032 and BC2-034).

## Target-Specific Recommendations

| Target                   | Recommended Preset | Persistence | Event Store |
| ------------------------ | ------------------ | ----------- | ----------- |
| Node.js (single)         | `'legacy'`         | `false`     | Memory      |
| Node.js (multi-instance) | `'modern'`         | Redis       | Redis       |
| Vercel                   | `'stateless-api'`  | `false`     | Disabled    |
| Lambda                   | `'stateless-api'`  | `false`     | Disabled    |
| Cloudflare               | `'stateless-api'`  | `false`     | Disabled    |

On Cloudflare, `deployments[].sessions` keeps sessions in a Durable Object. A Worker that uses it takes a preset with sessions, such as the default `'legacy'` (see `deploy-to-cloudflare`).

## Verification

```bash
# Start server and test SSE
frontmcp dev

# Test SSE endpoint
curl -N http://localhost:3000/sse

# Test streamable HTTP
curl -X POST http://localhost:3000/ -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
```

## Common Patterns

| Pattern              | Correct                                                                          | Incorrect                                                  | Why                                                                                |
| -------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Choosing a preset    | `protocol: 'modern'`                                                             | `protocol: { sse: true, streamable: true, legacy: false }` | Use a preset when it matches your needs; custom config is for overrides only       |
| Serverless transport | `protocol: 'stateless-api'`                                                      | `protocol: 'legacy'` on Lambda                             | Legacy preset creates sessions that serverless cannot maintain between invocations |
| Distributed sessions | `distributedMode: true` with Redis `persistence` configured                      | `distributedMode: true` without Redis                      | Distributed mode requires Redis; omitting it causes a startup error                |
| Event store provider | `provider: 'redis'` for multi-instance, `provider: 'memory'` for single instance | `provider: 'memory'` behind a load balancer                | In-memory event store is not shared across instances, breaking SSE resumability    |
| Session TTL          | Set `defaultTtlMs` to match your expected session duration                       | Omitting `defaultTtlMs` when using Redis persistence       | Missing TTL can cause sessions to accumulate indefinitely in Redis                 |

## Verification Checklist

### Transport Protocol

- [ ] Correct preset is chosen for the deployment target (see Target-Specific Recommendations table)
- [ ] Custom protocol flags, if used, match whether the server should keep sessions (`stateless: true` serves without them)
- [ ] Legacy SSE is disabled when all clients support modern MCP protocol

### Session and Persistence

- [ ] `protocol` is `'stateless-api'` for serverless deployments (sessions follow `protocol`; `sessionMode` is removed in 2.0)
- [ ] No `transport.sessionMode` or top-level `session` left in the config: 2.0 refuses both (BC2-053, `frontmcp upgrade` deletes them). Use `protocol: 'stateless-api'` to serve without sessions and `transport.platformDetection` for platform detection
- [ ] `distributedMode` is enabled and Redis is configured for multi-instance deployments
- [ ] `defaultTtlMs` is set to a reasonable value when persistence is enabled

### Event Store

- [ ] Event store provider matches the deployment topology (memory for single, Redis for distributed)
- [ ] `maxEvents` and `ttlMs` are tuned for expected traffic volume
- [ ] Event store is disabled for stateless-api deployments

### Stream Keep-alive

- [ ] `transport.sse.heartbeatMs` is below the idle timeout of every proxy in front of the server (Cloudflare: 100 s)

### Runtime Validation

- [ ] Server starts without transport-related errors
- [ ] SSE endpoint (`/sse`) responds with `text/event-stream` when SSE is enabled
- [ ] Streamable HTTP endpoint (`/`) accepts JSON-RPC POST requests when streamable is enabled
- [ ] Clients can reconnect and resume SSE streams when event store is enabled

## Troubleshooting

| Problem                                                                                           | Cause                                                                      | Solution                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server rejects SSE connections                                                                    | SSE is disabled in the protocol config or preset                           | Switch to `'legacy'`, `'modern'`, or `'full'` preset, or set `sse: true` in custom config                                                                    |
| `distributedMode` startup error                                                                   | Redis persistence is not configured                                        | Add a `persistence.redis` block with valid connection details                                                                                                |
| Clients lose state after reconnect                                                                | Event store is disabled or using in-memory provider behind a load balancer | Enable event store with `provider: 'redis'` for distributed deployments                                                                                      |
| Serverless function times out on SSE                                                              | Using a stateful preset on a serverless target                             | Switch to the `'stateless-api'` preset                                                                                                                       |
| A long tool call fails with `524` behind Cloudflare, or is cut by a load balancer                 | The stream stays quiet longer than the proxy's idle timeout                | Keep `transport.sse.heartbeatMs` below that timeout (default 15 s). A 2026-07-28 call needs a `progressToken` to be answered as a stream                     |
| Session not found after server restart                                                            | In-memory sessions do not survive restarts                                 | Enable Redis persistence with `distributedMode: true`                                                                                                        |
| Streamable HTTP returns 404                                                                       | Streamable HTTP is not enabled in the current preset                       | Use `'modern'`, `'legacy'`, or `'full'` preset, or set `streamable: true` in custom config                                                                   |
| Startup fails with `transport.sessionMode is removed (BC2-053)` or `session is removed (BC2-053)` | The pre-1.0 session options are set; 2.0 removed them                      | Delete them (`frontmcp upgrade` does): `sessionMode: 'stateless'` → `protocol: 'stateless-api'`; `session.platformDetection` → `transport.platformDetection` |

## Examples

| Example                                                                                       | Level        | Description                                                                              |
| --------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------- |
| [`custom-protocol-flags`](../examples/configure-transport/custom-protocol-flags.md)           | Advanced     | Override individual protocol flags instead of using a preset for fine-grained control.   |
| [`distributed-sessions-redis`](../examples/configure-transport/distributed-sessions-redis.md) | Intermediate | Configure transport with Redis persistence for multi-instance load-balanced deployments. |
| [`stateless-serverless`](../examples/configure-transport/stateless-serverless.md)             | Basic        | Configure stateless transport for Vercel, Lambda, or Cloudflare deployments.             |

> See all examples in [`examples/configure-transport/`](../examples/configure-transport/)

## Reference

- **Docs:** [Runtime Modes and Transport Configuration](https://frontmcp.dev/learn/running-frontmcp-anywhere)
- **Related skills:** `configure-auth`, `create-plugin`
