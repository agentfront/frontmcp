---
name: setup-redis
description: Provision and configure Redis or Upstash for session storage and distributed state
---

# Configure Redis for Session Storage and Distributed State

## When to Use This Skill

### Must Use

- The server uses Streamable HTTP transport and sessions must survive reconnects
- Multiple server instances run behind a load balancer and need shared state (sessions, rate limits)
- Deploying to serverless (Vercel, Lambda) where no local filesystem or in-process storage exists. Cloudflare Workers take Upstash only, or their own KV, D1 and Durable Objects (see `deploy-to-cloudflare`)

### Recommended

- Resource subscriptions with `subscribe: true` across **multiple server instances** (distributed pub/sub)
- Auth sessions or elicitation state must persist across server restarts
- Distributed rate limiting is configured in the throttle guard

### Skip When

- Running a single-instance stdio-only server for local development -- use `setup-sqlite` or in-memory stores (resource subscriptions work in-memory without Redis)
- Only need to configure session TTL and key prefix on an already-provisioned Redis -- use `configure-session`
- Deploying a read-only MCP server with no sessions, subscriptions, or stateful tools
- Using resource subscriptions on a single server instance -- subscriptions work in-memory out of the box

> **Decision:** Use this skill to provision and connect Redis (Docker, existing instance, or Upstash); use `configure-session` to tune session-specific options after Redis is available.

> **Package:** `ioredis` is an optional peer of `@frontmcp/sdk`. Install it in a Node project that uses Redis (`npm i ioredis`); `frontmcp create` adds it when you pick Redis.

## Step 1 -- Provision Redis

### Option A: Docker (local development)

Create `docker-compose.yml` in the project root:

```yaml
services:
  redis:
    image: redis:7-alpine
    ports:
      - '127.0.0.1:6379:6379' # loopback only: a password-less Redis must not face the network
    volumes:
      - redis_data:/data
    command: redis-server --appendonly yes --maxmemory 256mb --maxmemory-policy allkeys-lru
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 10s
      timeout: 3s
      retries: 3

volumes:
  redis_data:
```

Start the container:

```bash
docker compose up -d redis
```

Projects from `frontmcp create --target node --redis docker` already have `ci/docker-compose.yml`: it publishes Redis on `127.0.0.1:6379` only, runs the app with `NODE_ENV=production` by default, and `ci/Dockerfile` runs as the `node` user with a `/healthz` `HEALTHCHECK`. Set `MCP_SESSION_SECRET` in `ci/.env.docker` (git-ignored; after cloning, copy the committed `ci/.env.docker.example` to it) or export it in the shell, and run compose with `--env-file ci/.env.docker` — the generated `docker:up` / `docker:down` / `docker:build` scripts do; compose refuses to start any service while the secret is unset.

Verify the connection:

```bash
docker compose exec redis redis-cli ping
# Expected output: PONG
```

### Option B: Upstash (Vercel deployments)

Upstash is a managed Redis reached over a REST API, through `@upstash/redis`. No Docker or external Redis is needed. It replaces Vercel KV, which FrontMCP 2.0 removes (BC2-052).

1. Install the client: `npm install @upstash/redis`.
2. Create an Upstash Redis database from the Vercel Marketplace (Storage > Upstash for Redis) or in the Upstash console, and connect it to the project.
3. Set the store's REST URL and token as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the Vercel project, or pass them as `url` and `token`. A store Vercel moved from KV keeps its `KV_REST_API_URL` and `KV_REST_API_TOKEN`: pass those as `url` and `token`.

### Option C: Existing Redis Instance

If you already have a Redis server (managed cloud, self-hosted, or shared dev instance), collect:

- **Host**: the hostname or IP (e.g., `redis.internal`, `10.0.0.5`)
- **Port**: default `6379`
- **Password**: if auth is enabled
- **TLS**: whether the connection requires TLS (most cloud providers require it)
- **DB index**: default `0`

### Option D: Redis Cluster (AWS ElastiCache with cluster mode on, Azure Cache Enterprise, self-hosted)

A Redis Cluster spreads the keys over several masters. A plain client pointed at its endpoint answers `MOVED <slot> <host>:<port>` for every key another master owns, so FrontMCP has to be told it is a cluster (`cluster: true`, Step 2). One reachable node is enough: the client discovers the rest. Collect the **configuration endpoint** (ElastiCache: `<name>.xxxxxx.clustercfg.<region>.cache.amazonaws.com:6379`), the AUTH token if set, and whether in-transit encryption (TLS) is on. A cluster has database `0` only.

## Step 2 -- Configure the FrontMCP Server

The `redis` field in the `@FrontMcp` decorator accepts a `RedisOptionsInput` union type. There are three valid shapes:

### For Redis (Docker or existing instance)

Update the `@FrontMcp` decorator in `src/main.ts`:

```typescript
import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  redis: {
    provider: 'redis', // 'redis' literal (required)
    host: process.env['REDIS_HOST'] ?? 'localhost', // string (required)
    port: parseInt(process.env['REDIS_PORT'] ?? '6379', 10), // number (default: 6379)
    password: process.env['REDIS_PASSWORD'], // string (optional)
    db: 0, // number (default: 0)
    tls: false, // boolean (default: false)
    keyPrefix: 'mcp:', // string (default: 'mcp:')
    defaultTtlMs: 3600000, // number (default: 3600000 = 1 hour)
  },
})
export default class Server {}
```

For TLS connections (cloud-hosted Redis):

```typescript
redis: {
  provider: 'redis',
  host: process.env['REDIS_HOST'] ?? 'redis.example.com',
  port: parseInt(process.env['REDIS_PORT'] ?? '6380', 10),
  password: process.env['REDIS_PASSWORD'],
  tls: true,
  keyPrefix: 'mcp:',
},
```

Legacy format (without `provider` field) is also supported and auto-transforms to `provider: 'redis'`:

```typescript
redis: {
  host: 'localhost',
  port: 6379,
},
```

From a single connection URL (what managed Redis providers hand out). It is read into `host` / `port` / `password` / `db` at parse time; `rediss://` sets `tls: true`; the user part must be empty or `default`; percent-encode reserved password characters (`@` as `%40`, `%` as `%25`), since a malformed escape is a validation error:

```typescript
redis: {
  url: process.env['REDIS_URL'], // redis://:password@host:6379/0 (or rediss:// for TLS)
  keyPrefix: 'mcp:', // optional, as with the other forms
},
```

The URL is the base: `host` / `port` / `password` / `db` / `tls` beside it only fill in what the URL leaves out (`{ url: 'redis://cache:6379', password }` adds the password; `tls: true` upgrades a `redis://` URL). A field that contradicts the URL — another host, port, password or db, or `tls: false` with `rediss://` — is a validation error naming the field, never silently dropped. The URL's password may also come from `?password=`; a URL naming only the user (`redis://default@cache`) leaves it out, so a `password` beside it is used. `pubsub`, `throttle.storage.redis` and the job stores' `store.redis` follow the same rule.

A `redis` with neither `host` nor `url`, as when both come from unset variables, fails with `redis needs host or url`, on the server and in the generated CLI, wherever a `redis` option is read (`pubsub`, `jobs.store.redis`, `tasks.redis` and the others too); up to 1.10 the message was `Invalid input`.

The generated CLI (`frontmcp build --target cli`) and the `createTaskStore()` / `createElicitationStore()` factories read every form too, and refuse an unusable one (`TaskStoreNotSupportedError` / `ElicitationNotSupportedError` from the factories) instead of falling back to memory or to `REDIS_URL`. Up to 1.10 they took a `redis` only with a `host` (the CLI when its server config was an object rather than a `@FrontMcp` class), so a `url` there kept the tasks in memory or in the Redis of `REDIS_URL` / `REDIS_HOST`.

### For a Redis Cluster

Add `cluster: true` to the `host`/`port` (or `url`) form. FrontMCP then opens an ioredis `Cluster` from that endpoint, puts the password and TLS on every node, and keeps hostnames as they are, which an ElastiCache TLS certificate needs (it names the hostname, not the address it resolves to):

```typescript
redis: {
  provider: 'redis',
  host: process.env['REDIS_HOST'] ?? 'my-cluster.xxxxxx.clustercfg.use2.cache.amazonaws.com',
  port: 6379,
  password: process.env['REDIS_AUTH_TOKEN'], // ElastiCache AUTH token, if set
  tls: true, // ElastiCache in-transit encryption
  cluster: true,
},
```

The same with a URL: `redis: { url: process.env['REDIS_URL'], cluster: true }` (`rediss://` turns TLS on).

To name the seed nodes yourself, or to tune the ioredis `Cluster`, give `cluster` an object. `nodes` takes `{ host, port }`, `'host:port'` or `redis://` URLs; `options` are ioredis `ClusterOptions` applied over FrontMCP's defaults, and `options.redisOptions` over the per-node ones:

```typescript
redis: {
  cluster: {
    nodes: [{ host: '10.0.0.1', port: 7000 }, '10.0.0.2:7000'],
    options: { scaleReads: 'slave', redisOptions: { tls: { ca: process.env['REDIS_CA'] } } },
  },
  password: process.env['REDIS_AUTH_TOKEN'],
},
```

Every Redis-backed feature reads `cluster`: the session store, `transport.persistence.redis`, `pubsub`, elicitation, tasks, events, jobs (`jobs.store.redis`), the skills HTTP cache, the distributed HA relay, `auth.tokenStorage` / `auth.secureStore` `{ redis }`, the CIMD cache, and the Cache and Remember plugins. Keys keep the names they have on a single node: batched reads, writes and deletes go one key at a time on a cluster, and key listings use `SCAN` on every master. `db` other than `0` beside `cluster` is a validation error, as is a seed that is neither `host:port` nor a usable `redis://` URL; percent-encode a password that holds `#`, `?` or `@`. An error about a seed names it by its position (`redis.cluster.nodes[1]`) and never quotes it, since a seed URL can carry the password. A key listing refuses a pattern over 500 characters or 20 wildcards with `StoragePatternError`, as the memory and file stores do.

### For a client you made (ioredis or node-redis)

For IAM auth, Sentinel, custom TLS, or a client your app already shares, pass it as `client`, alone (no `host`/`url`/`cluster`/`password`/`db`/`tls` beside it). FrontMCP takes an ioredis `Redis` or `Cluster`, a node-redis client or cluster (`createClient()` / `createCluster()` from `redis` or `@redis/client`), or any object implementing `FrontMcpRedisClient` (from `@frontmcp/utils`). It is recognized by its shape, so a second copy of the package works too:

```typescript
import { createCluster } from 'redis';

const redisClient = createCluster({ rootNodes: [{ url: process.env['REDIS_URL'] }] });
// node-redis throws an 'error' event that has no listener, which ends the process
redisClient.on('error', (error) => console.error('[redis]', error.message));

@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  redis: { client: redisClient },
  transport: { persistence: { redis: { client: redisClient } } },
})
export default class Server {}
```

**A client with its own `keyPrefix`:** an ioredis `Redis` or `Cluster` created with `keyPrefix` puts it on the keys of its commands, but not on SCAN patterns. FrontMCP adds it to its key listings too, so a listing (an approval revocation, a sign-out that removes provider tokens, a cleanup) finds exactly the keys that client wrote, under its prefix. The same holds for `ioredisOptions.keyPrefix` and `?keyPrefix=` in `redis.url`. A node-redis client created with `keyPrefix` is refused: set FrontMCP's own `redis.keyPrefix` instead, which is the way to keep servers that share one Redis apart.

**Who owns the client:** you do. FrontMCP runs its commands on it (connecting a node-redis client that isn't open yet), never calls `quit()`/`disconnect()`/`close()` on it, and attaches no listeners to it. For pub/sub it opens copies with `duplicate()`; those are FrontMCP's and it closes them. Close your client after the server has stopped. `client` is code-only: it can't be written in a JSON config file.

### For Upstash

```typescript
import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  redis: {
    provider: 'upstash', // 'upstash' literal (required)
    // url and token are auto-detected from UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN env vars
    keyPrefix: 'mcp:', // string (default: 'mcp:')
    defaultTtlMs: 3600000, // number (default: 3600000)
  },
})
export default class Server {}
```

Jobs can't keep their runs in Upstash, since the job stores speak the Redis protocol: a `jobs.store.redis` with `provider: 'upstash'` stops startup with `JobStoreNotSupportedError` (`JOB_STORE_NOT_SUPPORTED`), where up to 1.10 it connected to a Redis on localhost. A top-level Upstash `redis` is passed over by the jobs, which keep their runs in the top-level `sqlite`, or in memory.

If you need to pass explicit credentials (e.g., in testing or non-Vercel environments):

```typescript
redis: {
  provider: 'upstash',
  url: process.env['UPSTASH_REDIS_REST_URL'],               // string (optional, default from env)
  token: process.env['UPSTASH_REDIS_REST_TOKEN'],           // string (optional, default from env)
  keyPrefix: 'mcp:',
},
```

## Step 3 -- How the SDK Builds the Session Store

You do not call any factory yourself. The SDK constructs the session store internally from the `redis` field on the `@FrontMcp` decorator. The framework handles:

- Lazy-loading `ioredis` or `@upstash/redis` to avoid bundling unused dependencies
- Automatic key prefix namespacing (appends `session:` to the base prefix you supply)
- Pre-connection for Upstash
- Falling back to an in-memory store when no `redis` (or `sqlite`) config is provided (single-instance dev only)

In other words, the only public API you interact with is the `redis: { ... }` block in the decorator config from Step 2. There is no `createSessionStore` helper exported from `@frontmcp/sdk` -- session store wiring is an internal concern of the framework.

If you need to share the same Redis config in another part of your code, declare it once and reuse it:

```typescript
import 'reflect-metadata';

import { FrontMcp, type RedisOptionsInput } from '@frontmcp/sdk';

const redis: RedisOptionsInput = {
  provider: 'redis',
  host: process.env['REDIS_HOST'] ?? 'localhost',
  port: parseInt(process.env['REDIS_PORT'] ?? '6379', 10),
  keyPrefix: 'mcp:',
};

@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  redis,
})
export default class Server {}
```

## Step 4 -- Pub/Sub for Resource Subscriptions (Multi-Instance Only)

> **Single-server note:** If you run a single server instance (stdio, binary, or single-instance HTTP), resource subscriptions work in-memory without any Redis or pub/sub configuration. Skip this step for local development and single-server deployments.

For **distributed multi-instance** deployments where subscription state must be shared across server instances, you need pub/sub. Pub/sub requires a real Redis instance: the `pubsub` option takes Redis only, and the `redis` option's Upstash store runs without pub/sub.

For a hybrid setup (Upstash for sessions, Redis for pub/sub):

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  redis: {
    provider: 'upstash',
    keyPrefix: 'mcp:',
  },
  pubsub: {
    provider: 'redis',
    host: process.env['REDIS_PUBSUB_HOST'] ?? 'localhost',
    port: parseInt(process.env['REDIS_PUBSUB_PORT'] ?? '6379', 10),
    password: process.env['REDIS_PUBSUB_PASSWORD'],
  },
})
export default class Server {}
```

The `pubsub` field accepts the same shape as `redis` but only supports `provider: 'redis'` or the legacy format (no Upstash support for pub/sub).

If only a Redis provider is configured (no Upstash), the SDK falls back to using the `redis` config for both sessions and pub/sub automatically. A separate `pubsub` config is only needed when using Upstash for sessions.

## Step 5 -- Transport Persistence Auto-Configuration

When `redis` is configured, the SDK automatically enables transport session persistence. The auto-configuration logic works as follows:

1. If `redis` is set and `transport.persistence` is not configured, persistence is auto-enabled with the global redis config.
2. If `transport.persistence` is explicitly `false`, persistence is disabled.
3. If `transport.persistence.redis` is explicitly set, that config is used instead.
4. If `transport.persistence` is an object without `redis`, the global redis config is injected.

Jobs use the global redis too when `jobs.store` names no backend: their runs live under `<keyPrefix>jobs:` (`mcp:jobs:` by default). Servers that share one Redis keep them apart by setting different `keyPrefix` values. The signed requests that [webhook workflows](../../frontmcp-development/references/create-workflow.md) accepted are kept there too, under `<keyPrefix>jobs:webhook:`, so each starts at most one run among all the instances; this holds with `jobs.store: false` as well. Those that webhook channels with `auth: { type: 'hmac' }` and the signed events publish endpoint accepted are kept there too, also when `events.store` is a store of its own, and so are used DPoP proofs (`auth.dpop`) in `transparent` mode, under `<keyPrefix>jobs:dpop:`: one write for each request that brings one.

Background tasks, elicitation and persistent questions take the global redis as well. Each one stays in memory with its switch, while the others keep using Redis: `tasks.store: false`, `elicitation.store: false`, `elicitation.persistent.storage: { type: 'memory' }`, `jobs.store: false` (and `transport.persistence: false` for sessions). In the browser build every store that would connect to Redis (these, `throttle.storage`, `auth.tokenStorage`, `auth.secureStore`, `skillsConfig.cache.redis` and the plugins' stores) stops startup with one `BrowserStoreUnavailableError` naming each store's switch, since a page has no TCP socket; leave `redis` out of the browser build's config. `throttle.storage` is the exception twice over: with `fallback: 'memory'` (the default outside production) the guard starts on per-instance counters with one warning, and a `redis: { client }` you built is used as it is.

> **Upstash from a page exposes its token.** They are reached over HTTPS, so the browser build allows them, but the REST token (`UPSTASH_REDIS_REST_TOKEN`, `UPSTASH_REDIS_REST_TOKEN`, or `token` in the config) goes into the page's bundle, where every visitor can read it and use it on the whole database. From a page, use only a token scoped to what every visitor may do (Upstash's read-only token, for example), or keep the store behind your server.

This means you do not need to configure `transport.persistence` separately when using the top-level `redis` field.

Sessions are kept under `<keyPrefix>session:`. With the default `keyPrefix` (`mcp:`, also when you write it out) a server has a prefix of its own there since 2.0, `mcp:<hash of info.name>:`, so servers with different names never share a session, and every instance of one server needs the same `info.name`. Two deployments of one server on the same Redis need a `keyPrefix` each.

## Step 6 -- Environment Variables

Add to your `.env` file:

```env
# Redis connection
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=

# Upstash (set in the Vercel project, and here for local testing)
# UPSTASH_REDIS_REST_URL=https://your-db.upstash.io
# UPSTASH_REDIS_REST_TOKEN=your-token

# Pub/Sub (only if different from main Redis)
# REDIS_PUBSUB_HOST=localhost
# REDIS_PUBSUB_PORT=6379
```

Confirm `.env` is in `.gitignore`. Never commit credentials.

## Step 7 -- Test the Connection

### Verify from the application

Start the server and check the logs for successful Redis connection:

```bash
frontmcp dev
```

Look for log lines like:

```text
[SessionStoreFactory] Creating Redis session store
[RedisStorageAdapter] Connected to Redis at localhost:6379
```

### Verify from the command line

```bash
# Docker
docker compose exec redis redis-cli -h localhost -p 6379 ping

# Existing instance
redis-cli -h <host> -p <port> -a <password> ping
```

### Verify keys are being written

After making at least one MCP request through HTTP transport:

```bash
redis-cli -h localhost -p 6379 keys "mcp:*"
```

You should see session keys like `mcp:<hash>:session:<session-id>`, or `<keyPrefix>session:<session-id>` with a `keyPrefix` of your own (then search for that one).

## Step 8 -- Multiple Instances and Redis Outages

### Share the secrets, not just Redis

Every instance behind the load balancer needs the **same** values:

- `MCP_SESSION_SECRET` -- session ids are encrypted with it. An id minted under a different secret is answered with HTTP 404 and the client re-initializes (every auth mode, including `public`, where the id is the caller's only credential). An anonymous session minted by one instance is honored by any instance with the same secret: the receiving instance recreates the transport from the stored session (in distributed mode it relays the request to the live node that owns the session, or takes the session over from a node that stopped).
- `VAULT_SECRET` (or a `JWT_SECRET` of 32 bytes or more) -- signs MCP 2026-07-28 `requestState`. Without either, each instance uses a random per-process key and a multi-round tool (`elicit()` / `sample()`) whose next round lands elsewhere asks its first question again. In production, `redis` or `transport.persistence` without either secret logs a startup warning (never in the browser build, which is one instance); each rejected round logs `mcp-20260728: rejected requestState` with `reason: 'bad-signature'` and a `hint` naming `VAULT_SECRET`.

### What happens when Redis is down at startup

- `redis` and `transport.persistence` fall back to in-memory storage and log the failure (`[TransportService] Failed to connect to redis - session persistence disabled`); the server starts.
- If Redis stops answering while the server runs (a paused container, a partition that doesn't reset TCP), a request for a session the instance holds in memory waits at most `transport.persistence.sessionCheckTimeoutMs` (default `500`) for the "is the session still stored" check, then serves the session from memory and logs `Could not confirm the session is still stored — serving it here` with `The session store did not answer within 500 ms`.
- `throttle.storage` fails closed: startup aborts with `GuardStorageUnavailableError` (`throttle.storage (redis) is unavailable: …`), the default in production. If Redis goes away while the server runs, a rate-limited call is refused with the same error, not `Internal FrontMCP error` (HTTP 503 from the `global` check; an `isError` result with `_meta.code: 'GUARD_STORAGE_UNAVAILABLE'` inside `tools/call`). Opt in to per-instance counters explicitly (they also cover a mid-run outage):

```typescript
throttle: {
  enabled: true,
  storage: {
    type: 'redis',
    redis: { config: { host: process.env['REDIS_HOST'] ?? 'localhost', port: 6379 } },
    fallback: 'memory', // per-instance counters while Redis is down
  },
},
```

`throttle.storage` takes the `@frontmcp/utils` storage shape (`{ type: 'redis', redis: { config } }`, `{ type: 'redis', redis: { url } }` or `{ type: 'redis', redis: { config: { url } } }`), not the top-level `redis` shape (which takes `{ host, ... }` or `{ url }`).

## Common Patterns

| Pattern               | Recommended                                                                              | Less explicit                                           | Why                                                                                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis provider field  | `redis: { provider: 'redis', host: '...', port: 6379 }`                                  | `redis: { host: '...', port: 6379 }` without `provider` | Both forms are type-safe (the SDK's `RedisOptions` union accepts both shapes), but explicit `provider: 'redis'` improves clarity and intent                                                               |
| Environment variables | `host: process.env['REDIS_HOST'] ?? 'localhost'`                                         | Hardcoding `host: 'redis.internal'` in source           | Hardcoded values break across environments (dev, staging, prod); always read from env with a sensible fallback                                                                                            |
| Upstash credentials   | Read `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` from the environment        | Writing the token into the `redis` config object        | Environment variables keep tokens out of the source and let them rotate; written values risk stale or committed secrets                                                                                   |
| Docker persistence    | `command: redis-server --appendonly yes` in docker-compose                               | Running Redis without `--appendonly` in development     | Without AOF persistence, data is lost on container restart; `--appendonly yes` preserves data across restarts                                                                                             |
| Pub/sub with Upstash  | Separate `pubsub: { provider: 'redis', ... }` alongside `redis: { provider: 'upstash' }` | Expecting Upstash to handle pub/sub                     | The `redis` option's Upstash store has no pub/sub; a real Redis instance is required for distributed resource subscriptions (single-instance servers use in-memory subscriptions and do not need pub/sub) |

## Verification Checklist

### Provisioning

- [ ] Redis is reachable (`redis-cli ping` returns `PONG`, or Upstash dashboard shows the store is active)
- [ ] Docker container is running and healthy (`docker compose ps` shows `healthy` status)
- [ ] For existing instances: host, port, password, and TLS settings are correct

### Configuration

- [ ] The `redis` block is present in the `@FrontMcp` decorator with a valid `provider` field (`'redis'` or `'upstash'`)
- [ ] Environment variables (`REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`) are set in `.env`
- [ ] `.env` file is listed in `.gitignore` -- credentials are never committed
- [ ] For Upstash: `provider: 'upstash'` is set and KV environment variables are present

### Runtime

- [ ] The server starts without Redis connection errors in the logs
- [ ] `redis-cli keys "mcp:*"` shows keys after at least one MCP request through HTTP transport
- [ ] For pub/sub: a separate `pubsub` config pointing to real Redis is provided when using Upstash for sessions

## Troubleshooting

| Problem                                                                                           | Cause                                                                                              | Solution                                                                                                          |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ECONNREFUSED 127.0.0.1:6379`                                                                     | Redis is not running or Docker container is stopped                                                | Start the container with `docker compose up -d redis` or check the Redis service status                           |
| `NOAUTH Authentication required`                                                                  | Password is set on Redis but not provided in config                                                | Add `password` to the `redis` config or set `REDIS_PASSWORD` environment variable                                 |
| `ERR max number of clients reached`                                                               | Too many open connections from the application                                                     | Set `maxRetriesPerRequest` or use connection pooling; check for connection leaks                                  |
| Upstash `401 Unauthorized`                                                                        | Missing or invalid Upstash tokens in the environment                                               | Verify `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the Vercel dashboard and redeploy               |
| Sessions lost after container restart                                                             | Redis running without append-only persistence                                                      | Add `--appendonly yes` to the Redis command in docker-compose or use a managed Redis with persistence enabled     |
| Startup fails with `GuardStorageUnavailableError`                                                 | `throttle.storage` Redis is unreachable; rate limits fail closed                                   | Bring Redis up, or set `throttle.storage.fallback: 'memory'` to start with per-instance counters                  |
| Startup fails with `redis needs host or url`                                                      | Both come from variables that are unset where the server starts                                    | Set `REDIS_URL` (or `REDIS_HOST`) in that environment                                                             |
| `ReplyError: MOVED 12182 10.0.1.5:6379`, then `404` / `500` for sessions another instance opened  | The endpoint is a Redis Cluster, opened as a single node                                           | Add `cluster: true` beside `host`/`port` or `url` (or pass your own cluster `client`)                             |
| `None of startup nodes is available` on a TLS cluster                                             | A client of your own resolves hostnames, so TLS checks an IP                                       | Let FrontMCP open it (`cluster: true`), or pass `dnsLookup: (address, cb) => cb(null, address)` to your `Cluster` |
| `redis.db is 1, but a Redis Cluster has database 0 only`                                          | `db` set beside `cluster`                                                                          | Drop `db` (a cluster has database 0 only)                                                                         |
| `redis.client carries its own connection; drop host beside it`                                    | `client` and connection fields together                                                            | Keep one: the `client`, or `host`/`url`/`cluster`                                                                 |
| Startup fails with `JobStoreNotSupportedError`                                                    | `jobs.store.redis` is Upstash, which the job stores cannot use                                     | Point `jobs.store.redis` at a Redis server, or use `jobs.store.sqlite` or `jobs.store: false`                     |
| Clients get 404 for a session they just used (load-balanced)                                      | Instances run with different `MCP_SESSION_SECRET` values                                           | Set the same `MCP_SESSION_SECRET` on every instance                                                               |
| A 2026-07-28 tool repeats its first question; log shows `rejected requestState` / `bad-signature` | `VAULT_SECRET`/`JWT_SECRET` unset or different per instance, or only a `JWT_SECRET` under 32 bytes | Set `VAULT_SECRET` to the same value on every instance                                                            |

## Examples

| Example                                                                                 | Level        | Description                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [`docker-redis-local-dev`](../examples/setup-redis/docker-redis-local-dev.md)           | Basic        | Provision Redis with Docker Compose and connect a FrontMCP server for local session storage.                                                |
| [`hybrid-upstash-with-pubsub`](../examples/setup-redis/hybrid-upstash-with-pubsub.md)   | Advanced     | Use Upstash for session storage and a separate Redis instance for pub/sub resource subscriptions in distributed multi-instance deployments. |
| [`upstash-serverless`](../examples/setup-redis/upstash-serverless.md)                   | Intermediate | Configure a FrontMCP server with Upstash as the session store for serverless deployment.                                                    |
| [`redis-cluster-elasticache`](../examples/setup-redis/redis-cluster-elasticache.md)     | Intermediate | Run several FrontMCP instances on an AWS ElastiCache cluster (cluster mode on, TLS) with `cluster: true`.                                   |
| [`bring-your-own-redis-client`](../examples/setup-redis/bring-your-own-redis-client.md) | Advanced     | Hand FrontMCP an ioredis or node-redis client you built, and keep its lifecycle.                                                            |

> See all examples in [`examples/setup-redis/`](../examples/setup-redis/)

## Upgrading to 1.14

- `redis` (and every option that takes one) also takes `cluster` and `client`; existing host/port, url, legacy and Upstash configs behave as before.
- `@frontmcp/auth`'s `RedisConfig` (`auth.tokenStorage` / `auth.secureStore` `{ redis }`, `RedisSessionStore`) takes the same forms, so its `host` is optional now: code that reads `config.redis.host` checks it first, or uses `isRedisConnection()` from `@frontmcp/utils`.
- The parsed `RedisOptions` gains a client form (`{ provider: 'redis', client, keyPrefix, defaultTtlMs }`), so after `provider === 'redis'` `host` may be undefined. `isRedisProvider()` still narrows to the host form; `isRedisConnection()` covers every form.
- `createRedisClient()` from `@frontmcp/utils` is removed in 2.0 (BC2-183): `createRedisConnection()` takes the same settings plus `cluster` and `client`, and returns `{ client, owned, kind, isCluster }`; its `client` is the client `createRedisClient()` returned.
- A `RedisStateStoreLike` (the job state store's client) and the HA heartbeat client need `scan` instead of `keys`: FrontMCP lists keys with `SCAN` now, never `KEYS`.
- CachePlugin `type: 'redis-client'` no longer quits your client in `close()`.
- `auth.tokenStorage: { redis }` names the rows of authorization codes, pending authorizations and refresh tokens by a keyed hash of the value (`oauth:refresh:<HMAC-SHA256(k, token)>`, `k` derived from `JWT_SECRET`), not by the value, and keeps no code or refresh token in a row's value. Rows written by 1.13 are not read: each MCP client signs in again once, and the old rows expire on their own TTL. Every command still touches one key, on a cluster too. See `configure-auth`'s Upgrading to 1.14, which covers rolling upgrades.

## Reference

- [Redis Setup Docs](https://frontmcp.dev/reference/deployment/redis)
- Related skills: `configure-session`, `setup-project`, `setup-sqlite`, `configure-transport`
