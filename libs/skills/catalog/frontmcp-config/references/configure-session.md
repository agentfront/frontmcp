---
name: configure-session
description: Set up session storage with Redis, Vercel KV, or SQLite for persistent user state across requests
---

# Configure Session Management

This skill covers setting up session storage in FrontMCP. Sessions track authenticated user state, token storage, and request context across MCP interactions.

## When to Use This Skill

### Must Use

- Deploying to production where sessions must survive process restarts (Redis, Vercel KV, or SQLite required)
- Running multiple server instances behind a load balancer that need shared session state
- Using Streamable HTTP transport where sessions must persist across reconnects

### Recommended

- Configuring session TTL to match your workload pattern (interactive, agent, CI/CD)
- Namespacing session keys with a unique `keyPrefix` when sharing a Redis instance across multiple servers
- Setting up Vercel KV for serverless deployments on the Vercel platform

### Skip When

- Running a single-instance local development server -- the default in-memory store is sufficient
- Using stdio transport only where session persistence is not needed
- Need to provision Redis itself rather than configure sessions -- use `setup-redis` first, then return here

> **Decision:** Use this skill to choose and configure a session storage provider (memory, Redis, or Vercel KV) and tune TTL and key prefix settings; use `setup-redis` if Redis is not yet provisioned.

## Storage Providers

| Provider    | Use Case                                   | Persistence | Package Required                                       |
| ----------- | ------------------------------------------ | ----------- | ------------------------------------------------------ |
| `memory`    | Development/testing                        | None        | None (default)                                         |
| `redis`     | Node.js production                         | Yes         | `ioredis`                                              |
| `vercel-kv` | Vercel deployments                         | Yes         | `@vercel/kv`                                           |
| `sqlite`    | Single-node persistent (CLI / Docker / VM) | Yes         | `@frontmcp/storage-sqlite` (`better-sqlite3` optional) |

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

## Vercel KV

For Vercel deployments, use the `vercel-kv` provider. Credentials are read from environment variables set automatically by the Vercel platform:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: { provider: 'vercel-kv' },
})
class MyServer {}
```

Required environment variables (auto-injected when a KV store is linked to your Vercel project):

| Variable            | Description                    |
| ------------------- | ------------------------------ |
| `KV_REST_API_URL`   | Vercel KV REST endpoint        |
| `KV_REST_API_TOKEN` | Vercel KV authentication token |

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

Use a unique prefix per server to prevent session key collisions.

Sessions are not all that servers of one store share. Each server needs a prefix, a database or a file of its own for:

| State                                                 | What keeps it apart                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Sessions                                              | `redis.keyPrefix`; on SQLite, which has no prefix, a file of its own                 |
| Tasks                                                 | `tasks.keyPrefix` on Redis; on SQLite a file of its own                              |
| Tool approvals (Approval plugin)                      | `namespace` of the plugin                                                            |
| Credentials of `authProvidersVault`                   | `authProvidersVault.namespace`                                                       |
| `this.credentials`, `this.secureStore`, given consent | a prefix, database or file of its own for `auth.tokenStorage` and `auth.secureStore` |

`future: { storesPerServer: true }` does it for all of these at once: the keys name the server by its `info.name`, as 2.0 does by default. Turn it on for all instances of a server together. What was stored before is not found any more: clients open new sessions, users connect their credentials again, and approvals are asked again.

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

If your server uses resource subscriptions (clients subscribe to resource change notifications), you need a pub/sub channel. Vercel KV does not support pub/sub, so you must configure a separate `pubsub` block pointing at Redis even when using Vercel KV for sessions. The SDK reads `pubsub` from the `@FrontMcp` decorator and constructs the pub/sub channel automatically — there is no public subpath import for the factories:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  // Sessions in Vercel KV
  redis: { provider: 'vercel-kv' },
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

| Pattern                | Correct                                                                                      | Incorrect                                                              | Why                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Store construction     | Pass a `redis` config block to `@FrontMcp({ redis: { provider: ... } })`                     | Importing `createSessionStore` / `new RedisSessionStore(...)` directly | The SDK constructs and lazy-loads the right store internally based on `provider`; there is no public subpath   |
| Vercel KV provider     | `redis: { provider: 'vercel-kv' }`                                                           | Calling `createSessionStore({ provider: 'vercel-kv' })` from user code | The SDK awaits the async Vercel KV connection internally during startup                                        |
| Key prefix per server  | `keyPrefix: 'billing-mcp:session:'` unique per server                                        | Same `keyPrefix` across multiple servers sharing one Redis instance    | Shared prefixes cause session key collisions; one server may read or overwrite another's sessions              |
| Production storage     | `redis: { provider: 'redis', host: '...' }` or `redis: { provider: 'vercel-kv' }`            | Omitting redis config in production (falls back to memory)             | Memory sessions vanish on restart; all connected clients must re-authenticate and in-flight workflows are lost |
| Pub/sub with Vercel KV | Separate `pubsub` config pointing to real Redis alongside `redis: { provider: 'vercel-kv' }` | Expecting Vercel KV to handle pub/sub                                  | Vercel KV does not support pub/sub operations; a real Redis instance is required for resource subscriptions    |

## Verification Checklist

### Configuration

- [ ] `redis` block is present in the `@FrontMcp` decorator with a valid `provider` field (`'redis'` or `'vercel-kv'`)
- [ ] `keyPrefix` is unique per server when sharing a Redis instance
- [ ] `defaultTtlMs` matches the workload pattern (1 hour for interactive, 24 hours for agents, 10 minutes for CI/CD)

### Vercel KV

- [ ] `provider: 'vercel-kv'` is set in the `redis` config
- [ ] `KV_REST_API_URL` and `KV_REST_API_TOKEN` environment variables are present (auto-injected on Vercel)
- [ ] A separate `pubsub` config pointing to real Redis is provided if resource subscriptions are used

### Runtime

- [ ] Server starts without Redis connection errors in the logs
- [ ] `redis-cli keys "mcp:session:*"` shows session keys after an MCP request (for Redis provider)
- [ ] Sessions persist across server restarts (for Redis/Vercel KV providers)
- [ ] Sessions expire after the configured TTL

## Troubleshooting

| Problem                                | Cause                                                          | Solution                                                                                       |
| -------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Sessions lost after server restart     | Using the default in-memory store in production                | Configure `redis: { provider: 'redis' }` or `redis: { provider: 'vercel-kv' }` for persistence |
| `ECONNREFUSED` on startup              | Redis is not running or host/port is incorrect                 | Start the Redis container (`docker compose up -d redis`) or verify connection details          |
| Vercel KV `401 Unauthorized`           | Missing or invalid KV tokens                                   | Check `KV_REST_API_URL` and `KV_REST_API_TOKEN` in the Vercel dashboard and redeploy           |
| Session key collisions between servers | Multiple servers share the same Redis instance and `keyPrefix` | Set a unique `keyPrefix` per server (e.g., `billing-mcp:session:`, `api-mcp:session:`)         |
| Pub/sub not working with Vercel KV     | Vercel KV does not support pub/sub operations                  | Add a separate `pubsub` config pointing to a real Redis instance                               |

## Examples

| Example                                                                               | Level        | Description                                                                      |
| ------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------- |
| [`multi-server-key-prefix`](../examples/configure-session/multi-server-key-prefix.md) | Intermediate | Use unique key prefixes when multiple FrontMCP servers share one Redis instance. |
| [`redis-session-store`](../examples/configure-session/redis-session-store.md)         | Basic        | Configure Redis-backed session storage for production deployments.               |
| [`vercel-kv-session`](../examples/configure-session/vercel-kv-session.md)             | Intermediate | Configure Vercel KV for session storage in serverless Vercel deployments.        |

> See all examples in [`examples/configure-session/`](../examples/configure-session/)

## Reference

- [Session Storage Docs](https://frontmcp.dev/reference/deployment/redis)
- Related skills: `setup-redis`, `configure-auth`, `configure-transport`, `configure-elicitation`
