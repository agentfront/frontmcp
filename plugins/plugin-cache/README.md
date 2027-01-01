# @frontmcp/plugin-cache

A FrontMCP plugin that stores what a tool returns and answers the next call with the same arguments from the store,
without running the tool again. Use it for tools that are slow or costly and whose answer doesn't change every
call. Tools opt in one by one, with `cache` in `@Tool`, or by name, with `toolPatterns`. Entries live in memory, in
Redis, or in Upstash, and each entry belongs to the caller who made it unless you say otherwise.

[![npm](https://img.shields.io/npm/v/@frontmcp/plugin-cache.svg)](https://www.npmjs.com/package/@frontmcp/plugin-cache) [![License](https://img.shields.io/npm/l/@frontmcp/plugin-cache.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/plugin-cache @frontmcp/sdk
```

Requires Node.js 24 or later. Keep `@frontmcp/sdk` on the same version as this package. The Redis
client (`ioredis`) is included. `@upstash/redis` isn't: install it to use Upstash through `type: 'global-store'`.

## Usage

Register the plugin on the app whose tools it should cache, and mark those tools with `cache`:

```ts
import { CachePlugin } from '@frontmcp/plugin-cache';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'get_exchange_rate',
  description: 'The current exchange rate between two currencies',
  inputSchema: { from: z.string().length(3), to: z.string().length(3) },
  cache: { ttl: 300 }, // answer repeated calls from the cache for 5 minutes
})
export class GetExchangeRate extends ToolContext {
  async execute({ from, to }: { from: string; to: string }) {
    return { from, to, rate: await lookUpRate(from, to) };
  }
}

@App({
  id: 'rates',
  name: 'Rates',
  tools: [GetExchangeRate],
  plugins: [CachePlugin.init({ type: 'memory', keyByIdentity: false })], // the same rate for every caller
})
export class RatesApp {}
```

A cached answer skips `execute()`, and its result carries `_meta.cache: 'hit'`. `CachePlugin.init()` with no
argument, and `plugins: [CachePlugin]`, mean `type: 'memory'` with the defaults. On `@FrontMcp({ plugins })`, the
plugin caches every app's tools.

[`examples/basic`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-cache/examples/basic) is a small
server you can run, with two cached tools and a test.

## `cache` on `@Tool`

A tool is cached when it has `cache`, or its name matches `toolPatterns`. Nothing else is cached.

| Value                                   | An entry lives | Reading the entry                                          |
| --------------------------------------- | -------------- | ---------------------------------------------------------- |
| `cache: true`                           | `defaultTTL`   | Leaves its expiry as it was                                |
| `cache: { ttl: 60 }`                    | 60 seconds     | Leaves its expiry as it was                                |
| `cache: { ttl: 60, slideWindow: true }` | 60 seconds     | Gives it a full 60 seconds again                           |
| `cache: { ttl: 0 }`, or a negative TTL  | Not stored     | The tool isn't cached, even when `toolPatterns` matches it |

The key is a SHA-256 hash of the caller (see [Several callers](#several-callers)), the tool (`<app id>.<tool name>`), and the validated arguments
with object keys sorted. What an input schema makes of an argument is keyed by its value: plain JSON, a bigint, a `Date`,
`URL`, `Map`, `Set` or typed array. A call with anything else in its arguments, such as an instance of your own class, is
not cached, with a warning once per tool: return a plain object from the schema and build the instance in the tool. A result the tool returns with `isError: true` isn't stored.

## Invalidation

Entries go away when they expire, or when something invalidates them. A target is a tool name (every entry of that
tool), `{ tool, input }` (that tool's entries for those arguments, for every caller), `{ tag }`, or
`{ caller: 'current' }` (every entry of the caller making the call). On Redis and Upstash this holds for every server
instance that shares the store.

Invalidation is off until you set `invalidation: true`; off, a lookup makes the same store calls as in 1.15.0, and
`this.cache.invalidate()`, `cache.tags` and `cache.invalidates` throw `CachePluginConfigurationError`.

An invalidation renews a generation of the tool, call, caller or tag, and a cache key holds the generations of its
call, so invalidated entries are no longer found and expire unread. A target's `input` is validated by the tool first,
defaults included, as a call's is. With `invalidation: true` each lookup reads those generations first, in one more
round trip (one MGET; one GET per key, sent together, on a Redis Cluster).

A generation is kept for the longest entry TTL (`defaultTTL`, or a tool's longer `ttl`) and five minutes, and never
less than 30 days, so it outlives the entries it hid, including those of instances that share the store with other TTL
settings. An instance that keeps entries longer than 30 days must not share a store with instances whose longest TTL
is shorter than its own. A call that started before an invalidation and stores its result afterwards deletes it again.
Every instance that shares a store must set the same `invalidation`: an instance with it off reads the key a call had
before any invalidation, and can serve an entry another instance invalidated. For the same reason, turning
`invalidation` off again makes invalidated entries readable until they expire: change the store's `keyPrefix` (or clear
its cache keys) when you turn it off. A target with an `input` needs the named tool on the instance that invalidates, to
validate the input as the calls that cached entries did; a tool named alone does not.

A write tool's `invalidates` targets are worked out from its input before it runs. If the store does not take the
invalidation after the write, the write still answers, and that instance skips those entries until it can renew them:
a later lookup tries once, and after a failed try the next one waits 5 seconds. Until then no answer from before the
write is served there. Other instances that share the store can serve one, until that try succeeds or the entry
expires. A pending invalidation is kept in memory: a restart of the instance during the outage forgets it, and entries
from before the write are then served until they expire.
Until something is invalidated the key is the one 1.15.0 built.

```ts
CachePlugin.init({ type: 'redis', config: { host, port }, invalidation: true });

@Tool({
  name: 'get_customer',
  inputSchema: { id: z.string() },
  cache: { ttl: 300, tags: (input) => [`customer:${input.id}`] },
})
class GetCustomerTool extends ToolContext {
  /* ... */
}

@Tool({
  name: 'update_customer',
  inputSchema: { id: z.string(), name: z.string() },
  // Applied after each successful call; a tool that declares invalidates is never cached itself
  cache: { invalidates: (input) => [{ tool: 'get_customer', input: { id: input.id } }, 'list_customers'] },
})
class UpdateCustomerTool extends ToolContext {
  /* ... */
}

// From a tool, a resource, a prompt or an agent
await this.cache.invalidate({ tag: `customer:${id}` });
```

`this.cache.invalidate()` rejects when the store doesn't take the invalidation, so your code decides what follows: in a
tool that already changed something, catch the error, or declare `invalidates`, which never fails the call.

A tool is named as it's declared (`get_customer`) and means the calling app's tool: `{ tool, app }` names another
app's, and `{ tool, allApps: true }` the tool of that name in every app. A call that started before an invalidation
leaves nothing readable behind. The bypass header doesn't replace an entry: a call with it runs the tool and
leaves the old entry in place.

With `invalidation: true`, when a caller's `authProviders` credential changes (`this.authProviders.set()`, `rotate()`,
`revoke()` or `revokeAll()`), the plugin invalidates every entry of that caller, as `{ caller: 'current' }` does.
`deleteUser()` on the credentials vault invalidates the entries of the user it names. Entries of other callers stay.
With `invalidation` off, entries stay until they expire, and a server with an `authProvidersVault` says so once at
startup.

## Options

| Option           | Default                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`           | `'memory'`                   | Where entries are kept: `'memory'`, `'redis'`, `'redis-client'`, `'storage'` or `'global-store'`. Required when you pass options. Any other value makes `init()` throw a `CachePluginConfigurationError`.                                                                                                                                                                                                                                                                                                                                                                  |
| `defaultTTL`     | `86400` (a day)              | Seconds an entry lives when the tool's `cache` gives no `ttl`, and for tools matched by `toolPatterns`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `invalidation`   | `false`                      | Turn on `this.cache.invalidate()`, `cache.tags` and `cache.invalidates`. Each lookup then reads the generations of its call first. See [Invalidation](#invalidation).                                                                                                                                                                                                                                                                                                                                                                                                      |
| `keyByIdentity`  | `true`                       | Keep separate entries per caller. See [Several callers](#several-callers).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `singleFlight`   | `true`                       | Run concurrent identical cache misses once: the first call runs the tool and the others wait for its entry, up to `waitMs` (`{ waitMs }`, default 10 seconds), then run it themselves. On Redis and Upstash the first call takes a lock, so other instances wait too. `false` runs every miss (the 1.x default, #1643).                                                                                                                                                                                                                                                    |
| `keyBy`          |                              | A function of the tool context whose result is added to the key, so entries are kept apart per value, such as a connected account. It may return strings, numbers, booleans, bigints, Dates, and arrays and plain objects of them; anything else (`undefined` included), or a throw, leaves the call uncached with a warning. A tool's `cache.keyBy` applies too. `keyByGrants` keys by a hash of the caller's scopes, roles and permissions, and `keyByCredential(provider)` by a hash of the caller's credential for that provider (a caller without one is not cached). |
| `partition`      | `'grants'`                   | `'grants'` keys entries by the caller and a hash of their grants; `'caller'` by the caller alone, as in 1.x; `'token'` by a hash of the bearer token instead, the strictest isolation, and a call without a token isn't cached. A tool's `cache.partition` wins over the plugin's.                                                                                                                                                                                                                                                                                         |
| `toolPatterns`   | `[]`                         | Cache these tools too, without `cache` in their metadata. A tool name or `<app id>.<tool name>`, where `*` matches anything: `'catalog.*'`, `'get_*'`.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `bypassHeader`   | `'x-frontmcp-disable-cache'` | A request header that skips the cache for that call when its value is `true` or `1`. It must start with `x-frontmcp-`, or `init()` throws a `CachePluginConfigurationError`.                                                                                                                                                                                                                                                                                                                                                                                               |
| `maxEntries`     | `10000`                      | With `type: 'memory'`: the most entries kept. Past it, the least recently used entry is removed. `0` keeps any number.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `maxBytes`       | `67108864` (64 MiB)          | With `type: 'memory'`: the most bytes of keys and values kept, as UTF-8. Past it, the least recently used entries are removed. `0` keeps any size.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `config`         |                              | With `type: 'redis'`: `{ host, port, password?, db?, tls?, keyPrefix?, cluster?, commandTimeout?, maxRetriesPerRequest? }`. `cluster: true` makes the host a Redis Cluster endpoint. `commandTimeout` (default `2000`) is how many milliseconds a command waits for Redis.                                                                                                                                                                                                                                                                                                 |
| `commandTimeout` | `2000`                       | With `type: 'global-store'` on a Redis host or cluster: how many milliseconds a command waits for Redis.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `client`         |                              | With `type: 'redis-client'`: a client you created: ioredis `Redis` or `Cluster`, or a node-redis client or cluster. The plugin never closes it.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `storage`        |                              | With `type: 'storage'`: a `StorageConfig` from `@frontmcp/utils`, such as `{ type: 'cloudflare-kv' }` on a Cloudflare Worker.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `keyPrefix`      |                              | With `type: 'redis-client'` or `'storage'` (default `'cache:'`): put on every cache key, so servers that share one Redis keep their entries apart. `'global-store'` takes the server's `redis.keyPrefix` in every form.                                                                                                                                                                                                                                                                                                                                                    |

## Stores

`'memory'` keeps entries in the server's process: they're lost on restart and aren't shared between instances. It
keeps at most 10,000 entries and 64 MiB; set `maxEntries` and `maxBytes` to change that. For Redis, let the plugin
connect:

```ts
CachePlugin.init({
  type: 'redis',
  defaultTTL: 300,
  config: { host: 'localhost', port: 6379, password: process.env.REDIS_PASSWORD, db: 0 },
});
```

On a Redis Cluster (AWS ElastiCache with cluster mode on), add `cluster: true`:

```ts
CachePlugin.init({
  type: 'redis',
  config: { host: process.env.REDIS_HOST, port: 6379, password: process.env.REDIS_AUTH_TOKEN, tls: {}, cluster: true },
});
```

Or pass a client you already have (ioredis or node-redis, single node or cluster). It stays yours: `close()` leaves it
open, so close it yourself after the server stops.

```ts
import { Redis } from 'ioredis';

const redis = new Redis({ host: 'localhost', port: 6379 });

CachePlugin.init({ type: 'redis-client', client: redis, defaultTTL: 300 });
```

`'global-store'` uses the store configured on `@FrontMcp({ redis })`: Redis, or Upstash with
`redis: { provider: 'upstash' }` (which reads `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` when you don't pass `url`
and `token`). Without `redis`, the server doesn't start.

```ts
@App({ id: 'catalog', name: 'Catalog', plugins: [CachePlugin.init({ type: 'global-store' })] })
class CatalogApp {}

@FrontMcp({
  info: { name: 'shop', version: '1.0.0' },
  apps: [CatalogApp],
  redis: { host: 'localhost', port: 6379 },
})
export default class Server {}
```

`'storage'` caches in any `@frontmcp/utils` store. On a Cloudflare Worker that is usually KV, which suits a cache: fast
reads everywhere, eventually consistent. KV keeps a TTL of 60 seconds or more, and has no conditional write, so with
`singleFlight` only the calls of one isolate wait for each other. On D1 or a Durable Object the first call takes a lock
that every isolate sees. `frontmcp build --target cloudflare` writes the binding from `deployments[].storage`. For
Redis use `type: 'redis'`, which limits how long a command waits (see [A store that is down](#a-store-that-is-down)).

```ts
CachePlugin.init({ type: 'storage', storage: { type: 'cloudflare-kv' }, defaultTTL: 300 });
```

A browser build (`create()` in a web page, WebMCP) has no TCP socket for Redis: there `'redis'` and `'redis-client'`
throw `BrowserStoreUnavailableError` from `init()`, and `'global-store'` on a Redis `redis` throws it when the server
starts, before anything connects. The message names `type: 'memory'`. Upstash, over HTTPS, is allowed.

## Several callers

The plugin keeps the results of cached tools from one call to the next, and no arguments: the key holds a hash of them.
With `keyByIdentity: true`, the default, each caller gets their own entries: a signed-in user is keyed by their token's
subject, so one user never gets another user's cached answer. When the server sets `auth.tenant`, the caller's tenant
is part of the key too, so the same subject in two tenants gets two entries. Every key also names the server by its
`info.name`, so servers that share a store share no entry.

The default key, `partition: 'grants'` (2.0, #1644), also holds a hash of the caller's granted scopes, roles and
permissions, and of the apps their token names with `auth.incrementalAuth`, so a result computed under broader access is
not served under narrower access; 1.x entries are missed once after the upgrade. `partition: 'caller'` names the caller alone, as in 1.x. The account a tool reaches through
`authProviders` is not in the key: add it with `keyBy: keyByCredential('github')`.

- **A caller with no identity skips the cache.** A caller without a token subject, a client id or a session the server
  verified, such as an MCP 2026-07-28 client without authentication, runs the tool on every call, and the plugin
  neither reads nor stores an entry for it. An anonymous id (`anon:…`) counts as no identity. There's no error or
  warning.
- **A call that names another caller than its request skips the cache.** `this.callTool()` never makes one; code that
  runs the `tools:call-tool` flow with an auth info of its choice can. The cached tool finds the request's caller in
  `this.auth`, so its answer is not one for the caller the call names. An entry that every caller shares is still used,
  and `cache: { invalidates: [{ caller: 'current' }] }` drops the entries of the request's caller.
- **With `partition: 'token'`, so does a call that names another token than its request**, also one of the same caller,
  such as `this.callTool()` of an event object from a listener that a later request of its caller sets off.
- **For tools whose answer is the same for everyone** (exchange rates, a public catalog), set
  `keyByIdentity: false`. Every caller then shares one entry per tool and arguments, so never use it for tools whose
  answer depends on the caller's account, tenant or permissions.

### Callers a host names in process

A host names a caller in the `authContext` of a direct call or of the WebMCP plugin, in the `session` and `authToken` of
a connected client, or with `setAuthInfo()` of an in-memory server. What it gives decides whose the entries are:

| The host gives                                                                     | The entries are of                                                                             | Other sessions find them |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------ |
| `user.sub`; with `setAuthInfo()`, the same id as `clientId` too                    | the user                                                                                       | yes                      |
| `user.sub` and another `clientId`, or none, with `setAuthInfo()`                   | the user, with that client and token                                                           | no                       |
| a `clientId` and a `token`, without a `user.sub`                                   | the application, with that token                                                               | yes                      |
| a `clientId` alone                                                                 | every caller given that `clientId`                                                             | yes                      |
| a `token` alone, or with a `user` that has no `sub`                                | the token                                                                                      | no                       |
| a `user` without a `sub`, and no `token`, in a direct call or a connected client   | every caller given no more than that                                                           | yes                      |
| a `user` without a `sub`, and no `token`, with `setAuthInfo()` or on a WebMCP page | every such caller of the session                                                               | no                       |
| an `anon:…` id as `user.sub`, with an `iss` of the host's own                      | every such caller of the session, whichever `token` they have; with `setAuthInfo()`, the token | no                       |
| a tenant alone (`extra.tenant`)                                                    | the tenant                                                                                     | no                       |

Give every user a `sub`; a number is its text, and an `anon:…` one names nobody. A direct caller known by a token alone
shares no entries with other sessions, so another process on the same Redis, or the same one after a restart, starts
with none, as a new token does.

## Security

- **A hit skips `execute()` and nothing before it.** The SDK checks the caller's sign-in, the tool's authorities, its
  credentials and its rate limit on every call, a cached one too. A check your tool makes inside `execute()` doesn't run
  on a hit, so put it in `authorities`, or keep its result in the key with `keyBy`.
- **The key holds the caller, the caller's grants, the tool and its arguments.** Anything else the answer depends on,
  such as a header, the locale or a connected account, belongs in `keyBy`.
- **Results are stored readable.** They are plain JSON in the process, in Redis, in Upstash or in the `storage` store,
  and the plugin doesn't encrypt them. Keys are hashes, but the keys that `invalidation` adds have the tool's name or
  the tag in them, so put no secret in a tag. Choose what may be cached with the store's readers in mind.
- **The store is trusted.** Whoever can write to it decides what a cached tool answers. An entry must match the tool's
  `outputSchema`, when it has one, and nothing else is checked. Use a store that nothing else writes to, with a password
  from the environment and `tls`. A `keyPrefix` keeps the entries of two servers apart, but it protects neither.
- **Any client can skip the cache** with the bypass header, so the cache is no limit on the calls that reach your
  backend. Use `rateLimit` for that.
- **Left to you:** which tools to cache. The plugin caches every tool that `toolPatterns` matches, one that changes
  something too, and a hit doesn't make the change again.

## Limits

| Limit                                | Default          | Option                                  |
| ------------------------------------ | ---------------- | --------------------------------------- |
| How long an entry lives              | A day            | `defaultTTL`, and `cache.ttl` of a tool |
| Entries in memory                    | 10,000           | `maxEntries`                            |
| Size of the entries in memory        | 64 MiB           | `maxBytes`                              |
| Wait for an identical call that runs | 10 seconds       | `singleFlight.waitMs`                   |
| How long an invalidation is kept     | At least 30 days | None, see [Invalidation](#invalidation) |

- An entry larger than `maxBytes` isn't stored. `defaultTTL: 0` keeps entries until they are evicted or invalidated.
- `maxEntries` and `maxBytes` are for `type: 'memory'` only. In Redis, Upstash and a `storage` store, set the limits on
  the store.
- A store that fails costs a call its cache, never its answer. When a lookup fails, the tool runs and its result isn't
  stored. When the store doesn't take a result, a longer lifetime or a deletion, the call keeps its result. While locks
  fail, identical calls each run the tool.
- **The cache is no guard against a repeated effect.** In an outage identical calls run the tool again. For a tool that
  sends or charges something, use an idempotency key: `idempotent: true` on the tool, and
  `_meta['frontmcp/idempotency-key']` in the call.
- An outage gives one warning for each thing the store no longer does (lookups, writes, locks, invalidations), and a
  store that fails now and then gives one a minute at most.
- A command to Redis waits 2 seconds, and a lookup without an answer in that time is a miss. Set `commandTimeout` for
  another limit. See [A store that is down](#a-store-that-is-down).
- Only tool calls are cached: no resources, no prompts, and no result with `isError: true`.

### A store that is down

A call waits for its store until the store's client gives up. The longest waits of a call we measured in an outage, with
`invalidation: true`:

| Store                                                          | Redis refuses connections | Redis doesn't answer |
| -------------------------------------------------------------- | ------------------------- | -------------------- |
| `type: 'redis'`, as it is                                      | 2 seconds                 | 2 seconds            |
| `type: 'redis'`, `config: { host, port, commandTimeout: 500 }` | 1.5 seconds               | 1.1 seconds          |

A call can send several commands one after the other, so one that is running when the outage begins can wait longer.

- `commandTimeout` is in milliseconds, a whole number from 1 to 2147483647. `'redis'` takes it in `config`, and
  `'global-store'` beside `type` (`CachePlugin.init({ type: 'global-store', commandTimeout: 500 })`) for the Redis host
  or cluster of the server.
- A client you made (`'redis-client'`, or `redis: { client }` of the server) isn't touched: set its limit when you make
  it. Without one, a call waits as long as a Redis that doesn't answer keeps its connection open.
- `type: 'storage'` on a store of type `redis` has no limit either, and takes no `commandTimeout`. For Redis use
  `type: 'redis'`.
- When a command gave up and Redis carries it out later, the plugin deletes the result it stored, or gives back the lock.
  A result that another call stored under the same key meanwhile can go with it: the next call then runs the tool.
- With an Upstash that can't be reached a call waited 4.4 seconds at most. The Upstash client sets no limit for an
  answer that doesn't come.
- After a lost connection a client can send a command again that the store has carried out already. The plugin's client
  for a single Redis never does. Its clients for a cluster and for Upstash do, and so does a `'storage'` store on Redis
  or Upstash. A client you made decides itself. A call that finds its own lock this way holds it. An invalidation sent
  again undoes another one of the same target that came in between, for example from another server: the answers from
  just before that one are found again until they expire. Give data that must not be stale a short `ttl`, without
  `slideWindow`.

## Docs

- [Cache plugin reference](https://frontmcp.dev/reference/plugins/cache): every option, the key, hits, bypassing and
  troubleshooting, with runnable examples
- [Caching Results](https://frontmcp.dev/learn/caching-results): a step-by-step lesson
- [Plugins and adapters](https://frontmcp.dev/reference/plugins): where to register a plugin

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework this plugin extends
- [`@frontmcp/plugin-remember`](https://www.npmjs.com/package/@frontmcp/plugin-remember): `this.remember`, for values
  your tools store and read themselves
- [`@frontmcp/plugin-codecall`](https://www.npmjs.com/package/@frontmcp/plugin-codecall): depends on this plugin
- [`@frontmcp/plugins`](https://www.npmjs.com/package/@frontmcp/plugins): a meta-package that re-exports this plugin
  with three others

## Contributing

Source: [`plugins/plugin-cache`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-cache). Issues and
pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
