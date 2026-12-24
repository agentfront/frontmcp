---
name: configure-session
description: Set up session storage with Redis, Upstash, or SQLite for persistent user state across requests
---

# Configure Session Management

This skill covers setting up session storage in FrontMCP. Sessions track authenticated user state, token storage, and request context across MCP interactions.

## When to Use This Skill

### Must Use

- Deploying to production where sessions must survive process restarts (Redis, Upstash, or SQLite required)
- Running multiple server instances behind a load balancer that need shared session state
- Using Streamable HTTP transport where sessions must persist across reconnects

### Recommended

- Configuring session TTL to match your workload pattern (interactive, agent, CI/CD)
- Namespacing session keys with a unique `keyPrefix` when sharing a Redis instance across multiple servers
- Setting up Upstash for serverless deployments on the Vercel platform

### Skip When

- Running a single-instance local development server -- the default in-memory store is sufficient
- Using stdio transport only where session persistence is not needed
- Need to provision Redis itself rather than configure sessions -- use `setup-redis` first, then return here

> **Decision:** Use this skill to choose and configure a session storage provider (memory, Redis, or Upstash) and tune TTL and key prefix settings; use `setup-redis` if Redis is not yet provisioned.

## Storage Providers

| Provider  | Use Case                                   | Persistence | Package Required                                       |
| --------- | ------------------------------------------ | ----------- | ------------------------------------------------------ |
| `memory`  | Development/testing                        | None        | None (default)                                         |
| `redis`   | Node.js production                         | Yes         | `ioredis`                                              |
| `upstash` | Vercel deployments                         | Yes         | `@upstash/redis`                                       |
| `sqlite`  | Single-node persistent (CLI / Docker / VM) | Yes         | `@frontmcp/storage-sqlite` (`better-sqlite3` optional) |

Never use the memory store in production. Sessions are lost on process restart, which breaks authentication for all connected clients.

SQLite is set via the top-level `sqlite` block (not via `redis: { provider: ... }`).
See the [`setup-sqlite`](../../frontmcp-setup/references/setup-sqlite.md) skill
for the full walkthrough. The same top-level `sqlite` block is auto-threaded
into the task store and elicitation store unless they are individually
configured to use a different backend (issue #401).

## Redis (Production)

Configure Redis session storage via the `@FrontMcp` decorator:

```typescript
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ name: 'MyApp' })
class MyApp {}

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: {
    provider: 'redis',
    host: process.env['REDIS_HOST'] ?? 'localhost',
    port: Number(process.env['REDIS_PORT'] ?? 6379),
    password: process.env['REDIS_PASSWORD'],
  },
})
class MyServer {}
```

The SDK internally constructs a `RedisSessionStore` from the config block, lazy-loading `ioredis` so it is not bundled when you use a different provider. There is no need to import the factory yourself — pass the config to `@FrontMcp` and the SDK takes care of the rest.

## Upstash

For Vercel deployments, use the `upstash` provider. Credentials are read from `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, or passed as `url` and `token`; install `@upstash/redis`. FrontMCP 2.0 has no Vercel KV storage (BC2-052):

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: { provider: 'upstash' },
})
class MyServer {}
```

Required environment variables (set them in the Vercel project, from the Upstash store):

| Variable                   | Description                  |
| -------------------------- | ---------------------------- |
| `UPSTASH_REDIS_REST_URL`   | Upstash REST endpoint        |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash authentication token |

## Memory (Development Default)

When no Redis or KV configuration is provided, the SDK falls back to an in-memory store. This is suitable only for development:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  // No redis config -- defaults to memory
})
class MyServer {}
```

## Key Prefix

All persistent stores support a `keyPrefix` option that namespaces session keys. This is important when multiple FrontMCP servers share the same Redis instance:

```typescript
@FrontMcp({
  info: { name: 'billing-server', version: '1.0.0' },
  apps: [MyApp],
  redis: {
    provider: 'redis',
    host: 'shared-redis.internal',
    port: 6379,
    keyPrefix: 'billing-mcp:session:',
  },
})
class BillingServer {}
```

Without a `keyPrefix`, or with the default `mcp:`, the sessions of a server are kept under `mcp:<hash of info.name>:session:` since 2.0, so servers with different names do not collide. Set a prefix per deployment when two deployments of one server share a Redis.

## TTL Configuration

The `defaultTtlMs` option controls how long sessions live before expiring:

| Scenario                     | Recommended TTL         |
| ---------------------------- | ----------------------- |
| Interactive user sessions    | `3_600_000` (1 hour)    |
| Long-running agent workflows | `86_400_000` (24 hours) |
| Short-lived CI/CD operations | `600_000` (10 minutes)  |

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: {
    provider: 'redis',
    host: 'localhost',
    port: 6379,
    defaultTtlMs: 86_400_000, // 24 hours for agent workflows
  },
})
class MyServer {}
```

## Pub/Sub for Resource Subscriptions

If your server uses resource subscriptions (clients subscribe to resource change notifications), you need a pub/sub channel. The `redis` option's Upstash store does not carry pub/sub, so you must configure a separate `pubsub` block pointing at Redis even when using Upstash for sessions. The SDK reads `pubsub` from the `@FrontMcp` decorator and constructs the pub/sub channel automatically — there is no public subpath import for the factories:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  // Sessions in Upstash
  redis: { provider: 'upstash' },
  // Pub/sub requires real Redis
  pubsub: {
    provider: 'redis',
    host: process.env['REDIS_HOST'] ?? 'localhost',
    port: 6379,
  },
})
class MyServer {}
```

When the global `redis` config already points at a real Redis instance, `pubsub` falls back to it automatically and can be omitted.

## Common Patterns

| Pattern               | Correct                                                                                    | Incorrect                                                              | Why                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Store construction    | Pass a `redis` config block to `@FrontMcp({ redis: { provider: ... } })`                   | Importing `createSessionStore` / `new RedisSessionStore(...)` directly | The SDK constructs and lazy-loads the right store internally based on `provider`; there is no public subpath    |
| Upstash provider      | `redis: { provider: 'upstash' }`                                                           | Calling `createSessionStore({ provider: 'upstash' })` from user code   | The SDK awaits the async Upstash connection internally during startup                                           |
| Key prefix per server | `keyPrefix: 'billing-mcp:session:'` unique per server                                      | Same `keyPrefix` across multiple servers sharing one Redis instance    | Shared prefixes cause session key collisions; one server may read or overwrite another's sessions               |
| Production storage    | `redis: { provider: 'redis', host: '...' }` or `redis: { provider: 'upstash' }`            | Omitting redis config in production (falls back to memory)             | Memory sessions vanish on restart; all connected clients must re-authenticate and in-flight workflows are lost  |
| Pub/sub with Upstash  | Separate `pubsub` config pointing to real Redis alongside `redis: { provider: 'upstash' }` | Expecting Upstash to handle pub/sub                                    | The `redis` option's Upstash store has no pub/sub; a real Redis instance is required for resource subscriptions |

## Verification Checklist

### Configuration

- [ ] `redis` block is present in the `@FrontMcp` decorator with a valid `provider` field (`'redis'` or `'upstash'`)
- [ ] `keyPrefix` is unique per deployment when two deployments of one server share a Redis instance
- [ ] `defaultTtlMs` matches the workload pattern (1 hour for interactive, 24 hours for agents, 10 minutes for CI/CD)

### Upstash

- [ ] `provider: 'upstash'` is set in the `redis` config
- [ ] `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` environment variables are set (in the Vercel project on Vercel)
- [ ] A separate `pubsub` config pointing to real Redis is provided if resource subscriptions are used

### Runtime

- [ ] Server starts without Redis connection errors in the logs
- [ ] `redis-cli --scan --pattern "*:session:*"` shows session keys after an MCP request (for Redis provider)
- [ ] Sessions persist across server restarts (for Redis/Upstash providers)
- [ ] Sessions expire after the configured TTL

## Troubleshooting

| Problem                                | Cause                                                                                           | Solution                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Sessions lost after server restart     | Using the default in-memory store in production                                                 | Configure `redis: { provider: 'redis' }` or `redis: { provider: 'upstash' }` for persistence       |
| `ECONNREFUSED` on startup              | Redis is not running or host/port is incorrect                                                  | Start the Redis container (`docker compose up -d redis`) or verify connection details              |
| Upstash `401 Unauthorized`             | Missing or invalid Upstash tokens                                                               | Check `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the Vercel dashboard and redeploy |
| Session key collisions between servers | The servers share a Redis instance and a `keyPrefix` of their own, or have the same `info.name` | Set a unique `keyPrefix` per server (e.g., `billing-mcp:session:`, `api-mcp:session:`)             |
| Pub/sub not working with Upstash       | The `redis` option's Upstash store has no pub/sub                                               | Add a separate `pubsub` config pointing to a real Redis instance                                   |

## Examples

| Example                                                                               | Level        | Description                                                                      |
| ------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------- |
| [`multi-server-key-prefix`](../examples/configure-session/multi-server-key-prefix.md) | Intermediate | Use unique key prefixes when multiple FrontMCP servers share one Redis instance. |
| [`redis-session-store`](../examples/configure-session/redis-session-store.md)         | Basic        | Configure Redis-backed session storage for production deployments.               |
| [`upstash-session`](../examples/configure-session/upstash-session.md)                 | Intermediate | Configure Upstash for session storage in serverless Vercel deployments.          |

> See all examples in [`examples/configure-session/`](../examples/configure-session/)

## Reference

- [Session Storage Docs](https://frontmcp.dev/reference/deployment/redis)
- Related skills: `setup-redis`, `configure-auth`, `configure-transport`, `configure-elicitation`
