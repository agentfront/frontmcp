---
name: configure-throttle
description: Protect servers with rate limiting, concurrency control, execution timeouts, and IP filtering
---

# Configuring Throttle, Rate Limits, and IP Filtering

Protect your FrontMCP server with rate limiting, concurrency control, execution timeouts, and IP filtering — at both server and per-tool levels.

## When to Use This Skill

### Must Use

- Deploying a server to production where abuse protection and rate limiting are required
- Exposing expensive or destructive tools that need concurrency caps and execution timeouts
- Restricting access by IP address with allow/deny lists for compliance or security

### Recommended

- Enforcing per-session or per-IP request quotas to ensure fair resource distribution
- Adding global concurrency limits to prevent server overload under burst traffic
- Configuring distributed rate limiting across multiple server instances with Redis

### Skip When

- Running a local development server with stdio transport only -- throttle adds unnecessary overhead
- Only need CORS or port configuration without rate limiting -- use `configure-http`
- Need authentication or session management rather than rate limiting -- use `configure-session` or `configure-auth`

> **Decision:** Use this skill when your server needs protection against abuse, rate limiting, concurrency control, IP filtering, or execution timeouts at either the server or per-tool level.

## Production Default (since 2.0)

A production server (`NODE_ENV=production`) that serves HTTP gets a server-wide limit per caller unless `throttle` sets one: `PRODUCTION_THROTTLE_DEFAULTS` from `@frontmcp/sdk`.

| Limit               | Default                                                           |
| ------------------- | ----------------------------------------------------------------- |
| `global`            | `{ maxRequests: 600, windowMs: 60_000, partitionBy: 'caller' }`   |
| `globalConcurrency` | `{ maxConcurrent: 20, queueTimeoutMs: 0, partitionBy: 'caller' }` |

A `throttle` with `enabled: true` keeps its own limits and gets the default `global` and `globalConcurrency` it leaves out. `throttle: { enabled: false }` turns every limit off. A server on a Unix socket (`runUnixSocket()`, `FRONTMCP_DAEMON_SOCKET`) gets the default too; its callers have no address, so those without a user share one count. Development, tests, stdio, `createDirect()` and the CLI get no default. Counts live in memory unless `throttle.storage` (or `REDIS_URL`) names a shared store, so each instance counts on its own. A Cloudflare Worker with `sessions` counts a caller's requests over all its sessions, in each isolate on its own; tool limits and `globalConcurrency` are counted in the Durable Object of each session, so set `throttle.storage` there for one count (see `frontmcp-deployment`). Behind a load balancer, set `FRONTMCP_TRUST_PROXY=1`, or every anonymous caller shares the proxy's budget.

## Server-Level Throttle (GuardConfig)

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  throttle: {
    enabled: true,

    // Global rate limit (all requests combined)
    global: {
      maxRequests: 1000,
      windowMs: 60000, // 1 minute window
      partitionBy: 'global', // shared across all clients
      // also counts /oauth/*, /.well-known/* and the skills HTTP endpoints. With partitionBy 'session', 'userId',
      // 'tenant' or 'grantEntry', a request without a verified caller (those routes, an MCP request answered 401)
      // counts under its client IP; unauthenticated: 'none' leaves it uncounted (1.x did)
    },

    // Global concurrency limit (a tool called with this.callTool(), or by an agent during its run, runs inside its caller's slot)
    globalConcurrency: {
      maxConcurrent: 50,
      partitionBy: 'global',
    },

    // Default limits for individual tools (applied unless tool overrides)
    defaultRateLimit: {
      maxRequests: 100,
      windowMs: 60000,
    },
    defaultConcurrency: {
      maxConcurrent: 10,
    },
    defaultTimeout: {
      executeMs: 30000, // 30 second timeout
    },

    // IP filtering
    ipFilter: {
      allowList: ['10.0.0.0/8', '172.16.0.0/12'], // CIDR ranges
      denyList: ['10.1.2.3'], // checked before the allow list
      defaultAction: 'deny', // required for an allow list: with 'allow' (the default) it refuses nothing
      // trustProxy: true reads the client IP from X-Forwarded-For (trustedProxyDepth hops),
      // like FRONTMCP_TRUST_PROXY; false leaves it to that environment variable.
    },
  },
})
class Server {}
```

## Per-Tool Rate Limiting

Override server defaults on individual tools:

```typescript
@Tool({
  name: 'expensive_query',
  description: 'Run an expensive database query',
  inputSchema: {
    query: z.string(),
  },
  outputSchema: { rows: z.array(z.record(z.unknown())) },

  // Per-tool limits
  rateLimit: {
    maxRequests: 10,
    windowMs: 60000,
    partitionBy: 'session', // per-session rate limit
  },
  concurrency: {
    maxConcurrent: 3,
    queueTimeoutMs: 5000, // wait up to 5s for a slot
    partitionBy: 'session',
  },
  timeout: {
    executeMs: 60000, // 60 second timeout for this tool
  },
})
class ExpensiveQueryTool extends ToolContext {
  async execute(input: { query: string }) {
    const db = this.get(DB_TOKEN);
    return { rows: await db.query(input.query) };
  }
}
```

A tool's own `rateLimit` and `concurrency` are enforced without a `throttle` option, as are those of an agent, of the tools declared inside an `@Agent` and of its nested agents. `throttle.enabled: false` turns every guard off, including these, but not the auth option `publicAccess.rateLimit`, which still counts anonymous calls on `throttle.storage`.

## Background Tasks

A call that runs as a task counts in the same limits as an inline call, whichever `tasks.runner` runs it: the tool's `rateLimit` and `concurrency`, the `throttle` defaults and `globalConcurrency`. A run that a limit refuses ends its task with the error result of an inline call (`RATE_LIMIT_EXCEEDED`, `CONCURRENCY_LIMIT`, `QUEUE_TIMEOUT`): `failed` under 2025-11-25, `completed` with `result.isError` under 2026-07-28.

With `tasks.runner: 'cli'` the server takes the run's place in the limits before it starts the worker process, and frees the concurrency slot when that process ends. A worker goes on when its server stops: a server started again counts it only on a shared `throttle.storage`, for up to 5 minutes. `throttle.defaultTimeout` applies in the worker. A tool that the task's tool calls with `this.callTool()` is held to its own limits within that worker, counted in the worker's memory and not in `throttle.storage`. A generated CLI holds neither calls nor tasks to limits.

## `ipFilter` is enforced on every HTTP route

`allowList`, `denyList` and `defaultAction` are checked by the `checkIpFilter` stage that starts
every HTTP-facing flow, before the rate-limit check and before authentication:

- the MCP endpoint (`<entryPath>`, `/sse`, `/message`) -- rejected with HTTP 403 and JSON-RPC
  error `-32003`, `data.code: 'IP_REJECTED'` (`-32001` up to 1.x);
- `/oauth/*`, `/.well-known/*`, `llm.txt` / `llm_full.txt`, the skills HTTP API, custom
  `http.routes` (before `auth: true` verification), `/metrics` (before its bearer token is
  checked) and the files of the `http.userContent` listener -- rejected with HTTP 403 and
  `{ "error": "forbidden", "message": "Client IP rejected by ipFilter" }`.

Health and readiness probes (`/healthz`, `/readyz`, `/health`) are exempt. Up to 1.13 `/metrics`
and the `http.userContent` listener were exempt too. `IpBlockedError` / `IpNotAllowedError` are
not thrown by the built-in filter.

A request whose client IP is not known, or is no IP address, is rejected while there is a
`denyList`, because its rules cannot be applied (since 2.0). Without one it gets `defaultAction`.
The log names the reason: `request rejected by ipFilter`, `reason: 'unknown-address'`. A client on
the Unix socket of a server is a process of the same machine and has no address: no rule names it,
and `defaultAction` decides. An IPv4-mapped peer (`::ffff:203.0.113.7`,
how a dual-stack Node socket reports an IPv4 client) matches IPv4 rules.

An `ipFilter` block works on its own -- you do not need to configure a `global` rate limit
alongside it for the filter to run.

### Where the client IP comes from

| Runtime                                    | Client IP                                                          |
| ------------------------------------------ | ------------------------------------------------------------------ |
| Node / Express / serverless handler        | Socket peer                                                        |
| Behind a declared proxy                    | `X-Forwarded-For` (`FRONTMCP_TRUST_PROXY=true`, see below)         |
| Cloudflare Workers (incl. Durable Objects) | `CF-Connecting-IP` -- trusted only when running on Workers         |
| Deno                                       | `info.remoteAddr` -- use `Deno.serve(handler)`                     |
| Bun                                        | `server.requestIP(request)` -- use `Bun.serve({ fetch: handler })` |
| A `Request` a tool hands to the handler    | `remoteAddr` it is sent with (see `mount-in-web-frameworks`)       |

## `partitionBy: 'ip'` needs a declared trusted proxy

The client IP comes from the socket peer address. On Node.js it is the address the connection had when the server
accepted it, so a request keeps it, and counts under it, when its client disconnects (since 2.0). `X-Forwarded-For` and `X-Real-IP` are set
by whoever sent the request, so they are ignored unless you declare a trusted proxy:

```bash
FRONTMCP_TRUST_PROXY=true          # honour forwarded headers -- ONLY behind a real proxy
FRONTMCP_TRUSTED_PROXY_DEPTH=1     # how many proxies you run in front of the app
```

- Behind a load balancer **without** `FRONTMCP_TRUST_PROXY`, every request looks like it came
  from the balancer and all clients share one bucket.
- **With** it but no proxy actually in front, a caller forges the header and gets a fresh
  bucket per request, so the limit never triggers.

The client is read `FRONTMCP_TRUSTED_PROXY_DEPTH` hops back from the end of the chain: callers
can prepend entries, but only your own proxies append to it. The value is validated as an IP
address before use. A chain shorter than the configured depth was not built by your proxies,
so the socket peer is used instead.

> **`FRONTMCP_TRUST_PROXY` is only as good as your network boundary.** Trusting forwarded
> headers means trusting whoever can set them, so two things must hold:
>
> - **Every ingress path traverses the configured proxy chain.** If a caller can reach the
>   origin directly -- a public origin IP, a peered VPC, a second ingress that skips the
>   balancer -- they choose the whole `X-Forwarded-For` chain, and counting hops from its end
>   just lands on an address they picked.
> - **The edge strips and rebuilds the forwarded headers.** The outermost proxy must discard
>   any inbound `X-Forwarded-For` and `X-Real-IP` and write its own, so the only entries in
>   the chain are ones your proxies appended.
>
> With depth `1` and no `X-Forwarded-For` at all, `X-Real-IP` is used -- the single-hop nginx
> convention. It is never consulted alongside a chain, because a caller can send both.

On Cloudflare Workers, Deno and Bun the web-fetch adapter supplies the platform's peer
address (table above), so edge callers get their own buckets too.

When no IP can be established the request falls back to the authenticated user
(`user:<userId>`), and to a single `ip:unresolved` partition when there is no user either. It
never keys on the session id: `mcp-session-id` is caller-supplied and a request without one is
given a fresh UUID, so keying on it would mint a new budget per request. The shared bucket is
contended by design -- bounded contention beats an unbounded budget -- and declaring your proxy
is what takes callers out of it.

## Configuration Types

### RateLimitConfig

| Field         | Type                                                                | Default    | Description               |
| ------------- | ------------------------------------------------------------------- | ---------- | ------------------------- |
| `maxRequests` | `number`                                                            | —          | Max requests per window   |
| `windowMs`    | `number`                                                            | `60000`    | Window duration in ms     |
| `partitionBy` | `'global' \| 'ip' \| 'session' \| 'userId' \| 'tenant' \| 'caller'` | `'global'` | How to partition counters |

### ConcurrencyConfig

| Field            | Type                                                                | Default    | Description                                        |
| ---------------- | ------------------------------------------------------------------- | ---------- | -------------------------------------------------- |
| `maxConcurrent`  | `number`                                                            | —          | Max simultaneous executions                        |
| `queueTimeoutMs` | `number`                                                            | `0`        | How long to wait for a slot (0 = fail immediately) |
| `partitionBy`    | `'global' \| 'ip' \| 'session' \| 'userId' \| 'tenant' \| 'caller'` | `'global'` | How to partition counters                          |

### TimeoutConfig

| Field       | Type     | Default | Description              |
| ----------- | -------- | ------- | ------------------------ |
| `executeMs` | `number` | —       | Max execution time in ms |

### IpFilterConfig

| Field               | Type                | Default   | Description                                                                                                                      |
| ------------------- | ------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `allowList`         | `string[]`          | —         | Allowed IPs or CIDR ranges; refuses nobody else without `defaultAction: 'deny'` (startup warns). Startup refuses any other entry |
| `denyList`          | `string[]`          | —         | Blocked IPs or CIDR ranges; startup refuses any other entry                                                                      |
| `defaultAction`     | `'allow' \| 'deny'` | `'allow'` | Action when IP matches neither list, or no client IP is known and there is no `denyList`                                         |
| `trustProxy`        | `boolean`           | `false`   | `true` reads `X-Forwarded-For` like `FRONTMCP_TRUST_PROXY`; `false` defers to it                                                 |
| `trustedProxyDepth` | `number`            | `1`       | Proxies appending to `X-Forwarded-For`; read with `trustProxy: true`                                                             |

## Partition Strategies

- **`'global'`** — Single shared counter for all clients. Use for global capacity limits.
- **`'ip'`** — Separate counter per client IP. Use for per-client rate limiting. Where the host knows no address, a signed-in user is counted as under `'caller'`.
- **`'session'`** — Separate counter per MCP session the server verified; a `mcp-session-id` it does not accept is ignored. Use for per-session fairness. A request without a verified session (every MCP 2026-07-28 request, stateless HTTP, or a rejected session id) falls back to the signed-in user, counted as under `'caller'`; an anonymous caller is counted by its client IP (one shared `anonymous` counter where the host knows no address). A `throttle.global` partitioned by session, user or a function is checked right after authentication; one partitioned by `'ip'` or `'global'` is checked before it.
- **`'userId'`** — Separate counter per signed-in user. A user of another issuer than the server's own (`additionalIssuers`, `verifyIssuer: false`, or a provider in local mode) is counted by issuer and subject, so the same `sub` at two issuers has two counters, and so is every user of a server whose apps sign users in in more than one way (BC2-243). The user is the `clientId` of the auth info: over HTTP, in direct calls and on a WebMCP page that is the user's `sub`; with `setAuthInfo()` of an in-memory server it is what the host gives, so users given the ID of one application share a counter. A caller without a user is counted by its client IP, in a session or without one, so one that opens another session keeps its counter.
- **`'caller'`** — Separate counter per signed-in user (with the tenant), else per client IP: a user keeps one budget from any address, and anonymous callers are told apart by address, never by a session id they chose. A user of another issuer is counted by issuer and subject, as under `'userId'`. Checked right after authentication, like `'userId'`; the OAuth and discovery routes count it by IP.

## Distributed Rate Limiting

For multi-instance deployments, configure Redis storage in the guard:

```typescript
throttle: {
  enabled: true,
  storage: {
    type: 'redis',
    redis: { config: { host: 'redis.internal', port: 6379 } },
  },
  global: { maxRequests: 1000, windowMs: 60000 },
}
```

`storage` is a `StorageConfig` from `@frontmcp/utils` -- `type` picks the backend, and its options go under the matching key (`redis: { config }`, `redis: { url }` or `redis: { config: { url } }`, `upstash: { url, token }`, `sqlite: { path }`). Beside a URL, `config` fields only fill in what the URL leaves out (port, password, db, tls); a contradicting field fails at startup. It is NOT the top-level `redis` shape: `{ provider: 'redis', host, port }` has no `type` and none of the keys `throttle.storage` reads, so startup stops with a `GuardError` (`GUARD_STORAGE_UNKNOWN_KEYS`) naming them (BC2-016).

**Rate limits fail closed.** If the store is unreachable at startup, the server does not start: startup rejects with `GuardStorageUnavailableError` (`throttle.storage (redis) is unavailable: ...`), the default in production. If the store goes away while the server is running, a limited call is refused with the same error rather than `Internal FrontMCP error` (HTTP 503 from the `global` check; an `isError` result with `_meta.code: 'GUARD_STORAGE_UNAVAILABLE'` from a per-tool limit inside `tools/call`). To use per-instance counters instead (at startup and during a mid-run outage, going back to the store once it answers), opt in:

```typescript
storage: {
  type: 'redis',
  redis: { url: process.env['REDIS_URL'] },
  fallback: 'memory',
},
```

The top-level `redis` and `transport.persistence` behave differently: they fall back to in-memory storage with an error log.

In a browser build, which can't open Redis or SQLite, a `throttle.storage` on either with `fallback: 'memory'` (set, or the default outside production) starts on per-instance counters with one warning; with `fallback: 'error'` startup rejects with `BrowserStoreUnavailableError` naming `throttle.storage: { type: 'memory' }`. A Redis client you built (`redis: { client }`) is used as it is in a browser too: FrontMCP opens no connection for it.

### Several processes on one machine

When the server runs as many local processes (one per agent or terminal, say) with no Redis, share their limits through a SQLite file. Install `@frontmcp/storage-sqlite`; every process that names the same file shares the counters and concurrency slots:

```typescript
throttle: {
  enabled: true,
  storage: { type: 'sqlite', sqlite: { path: '/var/lib/my-server/guard.sqlite' } },
  defaultConcurrency: { maxConcurrent: 2 },
}
```

A missing `sqlite.path` or another invalid `sqlite` option fails at startup, even with `fallback: 'memory'`: `GuardStorageUnavailableError` names the option (`Invalid sqlite configuration: sqlite.path: is required ...`). See `setup-sqlite` for journal modes and busy timeouts.

Keys are `<keyPrefix><entity>:<partition>:<kind>:...`; a trailing `:` on `keyPrefix` is dropped. By default `keyPrefix` is `mcp:guard:<hash>:`, which names the server by its `info.name`, so servers on one store count apart (in 1.x `mcp:guard:`): `mcp:guard:<hash>:export_tickets:global:rl:...`. To count over two servers, set the same `keyPrefix` on both. Before 1.8.6 the default prefix wrote `mcp:guard::...`, so counters briefly split between versions during a rolling deploy.

## Verification

```bash
# Start server
frontmcp dev

# Test rate limiting (send 101 requests rapidly)
for i in $(seq 1 101); do
  curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:3000/ \
    -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
done
# Should see 429 responses after limit is exceeded
```

## Common Patterns

| Pattern                   | Correct                                                                                                                        | Incorrect                                                            | Why                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Per-tool override         | Set `rateLimit` on the `@Tool` decorator to override server defaults                                                           | Duplicating the full server-level `throttle` config inside each tool | Per-tool config merges with server defaults; only specify the fields you want to override                                          |
| Partition strategy        | Use `partitionBy: 'session'` for per-user fairness on shared tools                                                             | Using `partitionBy: 'global'` for all limits                         | Global partitioning means one abusive client can exhaust the quota for everyone                                                    |
| Distributed rate limiting | Configure `storage: { type: 'redis', redis: { config: { host, port } } }` in the throttle block for multi-instance deployments | Relying on in-memory counters with multiple server instances         | In-memory counters are per-process; each instance tracks limits independently, allowing N times the intended rate                  |
| IP filter ordering        | Set `defaultAction: 'deny'` with an explicit `allowList` for strict environments                                               | Setting `defaultAction: 'allow'` with only a `denyList`              | A deny-by-default posture is safer; new unknown IPs are blocked until explicitly allowed                                           |
| Concurrency queue timeout | Set `queueTimeoutMs` on concurrency config to queue excess requests briefly                                                    | Setting `queueTimeoutMs: 0` on expensive tools                       | Zero timeout immediately rejects excess requests instead of briefly queuing them, causing unnecessary failures during short bursts |

## Verification Checklist

### Configuration

- [ ] `throttle.enabled` is set to `true` in the `@FrontMcp` decorator for the server-level options (`global`, `globalConcurrency`, the `default*` settings, `ipFilter`). A tool's own `rateLimit`/`concurrency` apply without it; `throttle.enabled: false` turns every guard off
- [ ] `global.maxRequests` and `global.windowMs` are set to reasonable production values
- [ ] `defaultTimeout.executeMs` is configured to prevent runaway tool executions
- [ ] IP filter `defaultAction` matches your security posture (`allow` for open, `deny` for restricted)

### Per-Tool

- [ ] Expensive or destructive tools have explicit `rateLimit` and `concurrency` overrides
- [ ] `partitionBy` is set to `'session'` or `'ip'` for tools that need per-client fairness
- [ ] `queueTimeoutMs` is set on concurrency-limited tools to handle brief bursts

### Distributed

- [ ] Redis storage is configured in the throttle block for multi-instance deployments
- [ ] Redis connection is verified before deploying (see `setup-redis`)

### Runtime

- [ ] Sending requests beyond the rate limit returns HTTP 429 with `Retry-After`, and on the MCP endpoint JSON-RPC `-32603` with `data.code: 'RATE_LIMIT_EXCEEDED'` and `data.retryAfterMs` (`-32029` up to 1.x)
- [ ] Blocked IPs receive HTTP 403
- [ ] Tool executions that exceed `executeMs` return an `EXECUTION_TIMEOUT` error and abort `this.signal` and the tool's pending `this.fetch()` requests; the tool passes `this.signal` to other cancellable work so it stops too

## Troubleshooting

| Problem                                           | Cause                                                                                                                                                                                                                                                                       | Solution                                                                                                                                                                   |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rate limits not enforced across instances         | In-memory storage used with multiple server replicas                                                                                                                                                                                                                        | Configure `storage: { type: 'redis' }` in the throttle block to share counters                                                                                             |
| Startup fails with `GuardStorageUnavailableError` | The `throttle.storage` backend is unreachable; rate limits fail closed                                                                                                                                                                                                      | Bring the store up, or set `throttle.storage.fallback: 'memory'` to start with per-instance counters                                                                       |
| Redis-backed limits still per-instance            | `storage` written in the top-level `redis` shape (`{ provider: 'redis', host }`) with no `type`, so it was auto-detected as memory                                                                                                                                          | Use `{ type: 'redis', redis: { config: { host, port } } }`                                                                                                                 |
| All requests rejected with 403                    | `ipFilter.defaultAction` set to `'deny'` without any `allowList` entries; or a `denyList` or `defaultAction: 'deny'` where the runtime reports no client IP (a custom fetch wrapper that drops the second handler argument on Deno/Bun, a route handler of a web framework) | Add the allowed IP ranges to `allowList`, pass the platform's second argument through to the handler, or take `denyList` out and set `defaultAction: 'allow'`              |
| Tools timing out unexpectedly                     | `defaultTimeout.executeMs` too low for the tool's normal execution time                                                                                                                                                                                                     | Increase the global default or set a per-tool `timeout.executeMs` override                                                                                                 |
| `X-Forwarded-For` header ignored                  | No trusted proxy declared                                                                                                                                                                                                                                                   | Set `ipFilter.trustProxy: true` (and `trustedProxyDepth` for more than one hop), or the `FRONTMCP_TRUST_PROXY=true` / `FRONTMCP_TRUSTED_PROXY_DEPTH` environment variables |
| Rate limit resets not aligned with expectations   | `windowMs` misunderstood as a sliding window when it is a fixed window                                                                                                                                                                                                      | The window is fixed; all counters reset at the end of each `windowMs` interval                                                                                             |

## Examples

| Example                                                                                      | Level        | Description                                                                                 |
| -------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------- |
| [`distributed-redis-throttle`](../examples/configure-throttle/distributed-redis-throttle.md) | Advanced     | Configure Redis-backed rate limiting for multi-instance deployments behind a load balancer. |
| [`per-tool-rate-limit`](../examples/configure-throttle/per-tool-rate-limit.md)               | Intermediate | Override server defaults with per-tool rate limits and concurrency caps.                    |
| [`server-level-rate-limit`](../examples/configure-throttle/server-level-rate-limit.md)       | Basic        | Configure global rate limits and IP filtering at the server level.                          |

> See all examples in [`examples/configure-throttle/`](../examples/configure-throttle/)

## Reference

- [Guard Configuration Docs](https://frontmcp.dev/reference/sdk/guard)
- Related skills: `configure-http`, `configure-transport`, `setup-redis`, `configure-auth`
