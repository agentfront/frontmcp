# @frontmcp/plugin-remember

Gives the tools of a [FrontMCP](https://frontmcp.dev) server a small encrypted key-value memory, `this.remember`, so a
tool can store something on one call and read it on a later one: a user's language, a draft, the last record they
opened. Values are encrypted before they're stored, in memory, Redis or Upstash. Each value lives in a scope
(`session`, `user`, `tool` or `global`) that decides who can read it back. Turn on `tools.enabled` and the plugin also
gives the model four tools to remember things itself.

[![npm](https://img.shields.io/npm/v/@frontmcp/plugin-remember.svg)](https://www.npmjs.com/package/@frontmcp/plugin-remember) [![License](https://img.shields.io/npm/l/@frontmcp/plugin-remember.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/plugin-remember
```

The plugin runs inside a FrontMCP server, so your app needs `@frontmcp/sdk`, at the same version as this package, and
Node.js 24 or later. Its peer dependency `@frontmcp/lazy-zod` comes with the SDK.

For the Upstash store (`type: 'upstash'`, or `'global-store'` with an Upstash provider), also install
`@upstash/redis`; it isn't included. The Redis stores use `ioredis`, which is already a dependency.

## Usage

Register the plugin with `RememberPlugin.init()` in the `plugins` of `@FrontMcp` (every app) or of one `@App` (that
app only). Importing the package also tells TypeScript about `this.remember`.

```ts
import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'set_language',
  description: 'Set the language the user wants answers in',
  inputSchema: { language: z.string() },
})
class SetLanguageTool extends ToolContext {
  async execute({ language }: { language: string }) {
    await this.remember.set('language', language, { scope: 'user' });
    return { language };
  }
}

@Tool({ name: 'get_language', description: 'The language the user wants answers in', inputSchema: {} })
class GetLanguageTool extends ToolContext {
  async execute() {
    const language = await this.remember.get('language', { scope: 'user', defaultValue: 'en' });
    return { language };
  }
}

@App({ id: 'preferences', name: 'Preferences', tools: [SetLanguageTool, GetLanguageTool] })
class PreferencesApp {}

@FrontMcp({
  info: { name: 'assistant', version: '1.0.0' },
  apps: [PreferencesApp],
  plugins: [RememberPlugin.init({ type: 'memory' })],
})
export default class Server {}
```

[`examples/basic`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-remember/examples/basic) is a small
server you can run, with two tools like these and a test.

`user` scope needs a signed-in caller. An anonymous caller is refused with `RememberIdentityError`; see
[Several callers](#several-callers).

## Options

Every option is optional. `RememberPlugin.init()` and `plugins: [RememberPlugin]` both keep values in memory.

| Option                 | Type                                                                                | Default                                              | Description                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `type`                 | `'memory' \| 'redis' \| 'redis-client' \| 'upstash' \| 'storage' \| 'global-store'` | `'memory'`                                           | Where values are kept. See [Stores](#stores).                                                                                      |
| `keyPrefix`            | `string`                                                                            | `remember:<hash>:`                                   | Starts every key in the store. By default it names the server by its `info.name`; servers with the same prefix share their memory. |
| `defaultTTL`           | `number` (seconds)                                                                  |                                                      | How long a value set without `ttl` lives. A whole number; `0` means no default expiry.                                             |
| `encryption.enabled`   | `boolean`                                                                           | `true`                                               | Encrypt values before they're stored. With `false`, values are stored as plain JSON.                                               |
| `encryption.customKey` | `string`                                                                            |                                                      | The secret keys are derived from, in place of `REMEMBER_SECRET`. See [Encryption](#encryption).                                    |
| `config`               | `{ host, port, password?, db?, tls?, cluster? }`                                    |                                                      | With `type: 'redis'`: where to connect. `cluster: true` for a Redis Cluster endpoint.                                              |
| `client`               | ioredis `Redis`/`Cluster`, node-redis client/cluster                                |                                                      | With `type: 'redis-client'`: a client you created. The plugin never closes it.                                                     |
| `url`, `token`         | `string`                                                                            | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | With `type: 'upstash'`: the store's REST URL and token.                                                                            |
| `storage`              | `StorageConfig` from `@frontmcp/utils`                                              |                                                      | With `type: 'storage'`: the store, such as `{ type: 'cloudflare-d1' }` on a Cloudflare Worker.                                     |
| `tools.enabled`        | `boolean`                                                                           | `false`                                              | Register the [memory tools](#memory-tools).                                                                                        |
| `tools.prefix`         | `string`                                                                            |                                                      | Starts the memory tools' names: `'memory_'` gives `memory_recall`, and so on.                                                      |
| `tools.allowedScopes`  | `RememberScope[]`                                                                   | all but `tool`                                       | Which scopes the memory tools accept. Another scope fails with `RememberScopeNotAllowedError`.                                     |
| `tools.global.write`   | `'none' \| 'authenticated' \| 'any'`                                                | `'none'`                                             | Who may write `global` memory with the memory tools. Reading it follows `tools.allowedScopes`.                                     |
| `quota.maxEntries`     | `number`                                                                            |                                                      | The most values one owner keeps across `session`, `user` and `tool`. See [Privacy](#privacy).                                      |
| `quota.maxBytes`       | `number`                                                                            |                                                      | The most bytes (as stored) one owner keeps across those scopes.                                                                    |
| `retention.<scope>`    | `number` (seconds)                                                                  |                                                      | The longest a value of that scope is kept, from when it was stored, whatever its `ttl`.                                            |
| `retention.sweepEvery` | `number` (ms) \| `string`                                                           | `'1h'`                                               | How often the retention duty deletes values past their retention.                                                                  |
| `reindex`              | `boolean` \| `{ every? }`                                                           | `false`                                              | Index values stored before 2.0 once, in a duty. See [Reindex](#reindex-values-stored-before-20).                                   |
| `semantic`             | `{ embedder?, model?, cacheDir?, field?, minScore? }`                               |                                                      | Semantic recall with `search()`. See [Semantic recall](#semantic-recall).                                                          |
| `skipLegacyPurge`      | `boolean`                                                                           | `false`                                              | Don't delete entries written by older versions of the plugin, whose keys can no longer be read.                                    |
| `legacyPurgeDelayMs`   | `number`                                                                            | `86400000` (24 hours)                                | How long after the current key layout first reached the store to wait before that purge.                                           |

### Stores

| `type`           | Where values live                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `'memory'`       | A `Map` in the server's process. Lost on restart, and not shared between instances.                         |
| `'redis'`        | A Redis server, or a Redis Cluster with `config.cluster`, the plugin connects to with `config`.             |
| `'redis-client'` | Your own ioredis or node-redis client (single node or cluster), in `client`.                                |
| `'upstash'`      | Upstash, through `@upstash/redis`.                                                                          |
| `'storage'`      | Any `@frontmcp/utils` store in `storage`, such as a Cloudflare KV namespace, D1 database or Durable Object. |
| `'global-store'` | The store in `@FrontMcp({ redis })`: Redis, or Upstash. Without `redis`, the server doesn't start.          |

On a Cloudflare Worker, keep memories in D1 (`storage: { type: 'cloudflare-d1' }`, strongly consistent) or KV
(`{ type: 'cloudflare-kv' }`, eventually consistent: a write can take 60 seconds or more to reach other locations, and a
`ttl` must be 60 seconds or more). The store finds its binding (`FRONTMCP_DB`, `FRONTMCP_KV`) in the Worker's `env`;
`frontmcp build --target cloudflare` writes it from `deployments[].storage` in `frontmcp.config`.

```ts
RememberPlugin.init({ type: 'storage', storage: { type: 'cloudflare-d1' } });
```

The servers built from one `init()` with `type: 'storage'` share its store, each with a lease of its own: the store
connects when the first of them starts and disconnects when the last of them stops, also on a shared
`FrontMcpContainer`. A server that starts while it disconnects waits, then connects a new one.

A browser build (`create()` in a web page, WebMCP) has no TCP socket for Redis: there `'redis'` and `'redis-client'`
throw `BrowserStoreUnavailableError` from `init()`, and `'global-store'` on a Redis `redis` throws it when the server
starts, before anything connects. The message names `type: 'memory'`. Upstash, over HTTPS, is allowed.

## Several callers

The plugin keeps what your code or a memory tool stores, and nothing else of a call. The `scope` decides whose a value is:

| Scope               | Who can read a value back                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `session` (default) | The same session, as the server verified it. Without a verified session, the same signed-in caller. |
| `user`              | The same signed-in caller, across sessions.                                                         |
| `tool`              | The same caller as `session`, and only from the tool that stored it.                                |
| `global`            | Every caller.                                                                                       |

A session counts only when the server verified it, so a client can't read another's memory by sending its session id. A
scope with no caller to keep values apart throws `RememberIdentityError`: `user` scope for an anonymous caller, and
`session` or `tool` scope for an anonymous caller without a verified session. Under MCP 2026-07-28, which has no
sessions, `session` values belong to the signed-in caller and last across all their requests, so give
conversation-sized state a `ttl`.

User memory belongs to the subject together with the issuer of its token, so the same `sub` from two issuers names two
users. Entries that 1.13 or older stored are not found after the upgrade. When the server
sets `auth.tenant`, the caller's tenant is part of the key too, so the same `sub` in two tenants names two users;
without `auth.tenant` the key is unchanged.

## `this.remember`

`this.remember` is available in tools, resources, prompts and agents. Every method takes a `scope` option, which
defaults to `'session'`.

| Method                         | Returns                               | Description                                                                                                                     |
| ------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `set(key, value, options?)`    | `Promise<RememberEntry>`              | Stores a JSON-serializable `value`. Options: `scope`, `ttl` (seconds), `brand`, `metadata`.                                     |
| `get(key, options?)`           | `Promise<T \| undefined>`             | The value, or `options.defaultValue` when there is none or it expired.                                                          |
| `getEntry(key, options?)`      | `Promise<RememberEntry \| undefined>` | The value with its `brand`, `metadata`, `createdAt`, `updatedAt` and `expiresAt`.                                               |
| `update(key, value, options?)` | `Promise<boolean>`                    | Replaces the value, keeping its metadata, and its expiry unless you pass `ttl`. `false` when there's nothing to update.         |
| `knows(key, options?)`         | `Promise<boolean>`                    | Whether `get()` would find a value.                                                                                             |
| `forget(key, options?)`        | `Promise<void>`                       | Deletes the value.                                                                                                              |
| `search(query, options?)`      | `Promise<RememberSearchResult[]>`     | With `semantic`: the caller's values in a `scope` closest in meaning to `query` (`key`, `value`, `score`). `limit`, `minScore`. |
| `forgetAll(options?)`          | `Promise<number>`                     | Deletes everything this caller stored, in one `scope` or in `session`, `user` and `tool`. Returns how many values.              |
| `list(options?)`               | `Promise<string[]>`                   | The keys in a scope. `options.pattern` filters them with `*` and `?`.                                                           |

`this.get(RememberAccessorToken)` returns the same accessor, and `this.tryGet(RememberAccessorToken)` returns it or
`undefined` where the plugin isn't installed.

## Privacy

- **Erase a user.** `this.get(RememberEraserToken).eraseOwner({ userId, issuer, tenant })` deletes every value a user
  stored in the `session`, `user` and `tool` scopes, in every session, for account deletion and privacy requests.
  User memory is keyed by the token's `iss` and the caller's tenant (`auth.tenant`) as well as the user id, so pass
  the same `issuer` and `tenant` the user's tokens carry: with a user id alone it finds nothing of a user whose tokens
  name an issuer, and resolves to 0. For tokens without an `iss`, pass `issuer: ''`, and for what was
  stored for such a user before 2.0 call it a second time with the same `tenant` and without an `issuer`: that is kept under the user id alone,
  where a user a host names in process without an issuer has their values too. Erasure takes an issuer with a slash
  at its end or without; memory is kept under the `iss` as the token has it, so a host that names users in process gives
  the same. In-process callers (`create()`, `connect()`) have the issuer `direct`. Inside a
  request, `eraseOwner({ authInfo: this.getAuthInfo() })` keys the caller exactly as the accessor does.
  Each server on a store keeps its own values, so call it at each of them: a call erases what its server keeps and what
  is from before 2.0, and returns how many values these were, which says nothing about the other servers. Servers with
  the same `keyPrefix`, set by you, keep the same values, and one call erases them.
  `{ sessionId }` erases one session. `this.remember.forgetAll()` does the same for the caller. `global` values belong
  to no one and stay.
- **What erasure finds.** User values are found by the user's identity. Session and tool values live under a session
  id: a signed-in user's are found by the owner index written beside each value. Values stored before 2.0,
  or in a session before the caller signed in, have no index entry: erase them with `eraseOwner({ sessionId })`, or
  let their TTL expire them. Quotas and the retention sweep likewise count only indexed values: set `reindex: true` to
  index what a store already holds (see below).
- **Quotas.** With `quota`, a `set()` or `update()` that would take its owner (the signed-in user, else the verified
  session) past `maxEntries` or `maxBytes` fails with `RememberQuotaExceededError` (`REMEMBER_QUOTA_EXCEEDED`). It
  counts the values its server keeps, not those from before 2.0 that it still reads. A
  refused or failed write takes back only its own index entry: on the memory, Redis and Upstash stores, which compare
  and delete (or put the previous entry back) in one step (Upstash runs one Lua script through its REST API), a write of
  the same key that another instance finished meanwhile keeps its entry, and a replaced entry is never missing while it
  is put back. A store without compare-and-replace reads its own entry and writes the previous one over it, so the slot
  is never free, but a write of the same key that another instance lands between the two can be overwritten.
  `type: 'storage'` puts it back in one step on memory, Redis, Upstash, SQLite, Cloudflare D1 and Durable Objects. A
  write whose index entry never landed puts nothing back. A write's index entry gets the value's TTL only once the value
  is written (until then, that TTL or what the value it replaces has left, plus an hour; none while either has none), so
  a short `ttl` cannot expire it before a refused write puts the previous entry back, nor can a write that stops before
  its value lands leave the replaced value unindexed, and only while it still holds that write's entry: in one step on
  the memory, Redis and Upstash stores and on those storages, so a later write another instance finished keeps its own.
  When that TTL update fails, the write still succeeds and logs a warning: the value is stored and its entry describes
  it, and the entry expires at most an hour after the later of the value and the one it replaced. On one instance, the
  writes of one key run one at a time on every store.
- **Retention.** With `retention: { session: 3600 }`, a value is read as missing an hour after it was stored, `set()`
  never gives it a longer TTL, and a `@Duty` (`remember-retention`, one process per machine) deletes the expired ones
  every `sweepEvery`. It never deletes a value another writer replaced after the sweep read it.
- **Compare-and-delete.** Both guarantees above rest on deleting a key only while it still holds what was read, in one
  step. The memory, Redis and Upstash stores do (Upstash runs one Lua script through its REST API), and so does
  `type: 'storage'` on a store with its own compare-and-delete: memory, Redis, Upstash, SQLite, Cloudflare D1 and
  Durable Objects. Cloudflare KV, the filesystem and browser stores have none: there the sweep and the rollback read,
  then delete, and a write another instance lands in between can be lost.

To find a signed-in user's session values, the plugin writes a small index entry beside each one (and beside every
value when `quota` or `retention` is set), under `<keyPrefix>v2:owner:`.

### Reindex values stored before 2.0

```typescript
RememberPlugin.init({
  type: 'redis',
  config,
  quota: { maxEntries: 500 },
  retention: { session: 86_400 },
  reindex: true,
});
```

1.x wrote no index entries, and neither did 2.0 for values stored before `quota` or `retention` was set. With
`reindex` (`true`, or `{ every: '10m' }`), a `remember-reindex` duty (one process per machine) writes the missing
entries for the scopes the configuration indexes (all with `quota`, each scope with a `retention`), with when each value
was stored, read from the value. It writes an entry only where none is, so it never replaces one a write set; it
records in the store (`<keyPrefix>__reindex__`) once it went over every value, after which each run reads that one key;
a run that stopped, or failed to list the store's keys, continues on the next start, and a scope added to `retention`
later is indexed then. Call `this.get(RememberReindexToken).reindex()` to run it yourself; it resolves to
`{ indexed, complete, alreadyDone }`. A value it cannot decrypt or parse gets no entry.
It needs a store with an atomic insert (`setIfAbsent`): the `memory`, `redis` and `upstash` types, `type: 'storage'` on
memory, Redis, Upstash, SQLite, Cloudflare D1 or Durable Objects, or a custom store that has one. On another storage
(Cloudflare KV, the filesystem, browser stores) it writes nothing and logs a warning, as a write could set an entry
between its check and its insert.
A session or tool value is indexed under its session (`stateless-user:` sessions under their user): a value a
signed-in user stored in a session before 2.0 stays out of that user's erasure, as its key names no user; erase it by
`{ sessionId }`, or let retention remove it. When that user writes the key again, the session's entry goes, so
retention counts the new value from when it was written.

## Semantic recall

```typescript
RememberPlugin.init({
  semantic: { embedder: 'local' }, // VectoriaDB's embedding service: npm install vectoriadb @huggingface/transformers
  // or a remote API: semantic: { embedder: { embed: (texts) => myEmbeddingApi(texts) } }
});

await this.remember.set('drink', 'Prefers espresso, never tea', { scope: 'user' });
const [best] = await this.remember.search('what coffee do I like?', { scope: 'user', limit: 3 });
// best: { key: 'drink', value: 'Prefers espresso, never tea', score: 0.71, scope: 'user' }
```

- Each `set()` and `update()` embeds the value (or `semantic.field` of an object value) and keeps the vector in the
  value's own entry: encryption, scopes, quotas, retention and erasure apply to it as to the value.
- `search()` reads only the caller's values in the scope it names, so it never returns another caller's.
- `semantic.minScore` (default `0.3`) is the lowest cosine similarity returned.
- With `tools.enabled`, the plugin also registers `search_memories` (`query`, `scope?`, `limit?`).
- Nothing is loaded unless `semantic` is set. `vectoriadb` is an optional peer dependency, loaded on the first value
  the local embedder embeds; your own `embed()` needs no package.

## Encryption

With encryption on (the default), each value is encrypted with AES-256-GCM, with a key derived (HKDF-SHA256) from a
server secret and the scope's identity. The server secret is `encryption.customKey` when you set it, otherwise:

1. `REMEMBER_SECRET`, `MCP_MEMORY_SECRET` or `MCP_SESSION_SECRET` from the environment.
2. In development (`NODE_ENV` is `development` or `test`, or `FRONTMCP_DEV` is `1`), where there is a file system: a
   secret the plugin generates and saves to `.frontmcp/remember-secret.json`. Keep `.frontmcp/` out of version control.
3. In production, or where there is no file system (a browser, a Web Worker, an edge runtime such as Cloudflare
   Workers): a random secret for this process, with a warning. Values can't be read after a reload or restart, or by
   another instance.

Set `REMEMBER_SECRET`, or `encryption.customKey`, to the same value on every instance that shares a store.

A value opens only under the key it was stored under. A version before 2.0.0 did not bind values to their keys. When
memory is first used after a start, the log counts such values by scope. A start that finds none notes it in the store,
under `<keyPrefix>__bound__`, and later starts do not count again. To keep such values, start once with
`encryption.earlierValues: 'rewrite'`: the plugin binds every value of the store to the key it is found under, and logs
how many. Then remove the option: while it is on, a value of the earlier form is taken wherever it is. Where the log
says that some could not be bound, keep it for another start.

Without the option such a value is not opened, and nothing replaces it by accident:

- In `user`, `tool` and `global` scope, `get()`, `getEntry()` and `update()` throw `RememberEarlierEntryError`, and so does
  a `set()` of its key. `knows()` is true and `list()` names it. To give the value up, call `forget()`, then `set()`.
- In `session` scope it reads as missing and can be replaced, since it ends with the session. Where a signed-in caller
  has no session, that scope is kept for the user, and behaves like `user`.

## Memory tools

With `tools.enabled: true`, the plugin registers four tools, named with `tools.prefix` if you set one:

| Tool              | Arguments                                                                 |
| ----------------- | ------------------------------------------------------------------------- |
| `remember_this`   | `key`, `value`, `scope?`, `ttl?`, `brand?`                                |
| `recall`          | `key`, `scope?`                                                           |
| `forget`          | `key`, `scope?`                                                           |
| `list_memories`   | `scope?`, `pattern?`, `limit?` (default 50, at most 100)                  |
| `search_memories` | `query`, `scope?`, `limit?` (default 5, at most 20); only with `semantic` |

Their `scope` is `session` (the default), `user` or `global`. `remember_this` and `forget` take `global` only from the
callers that `tools.global.write` names. They don't offer `tool` scope: it belongs to the tool that runs the call, so
`recall` would never find what `remember_this` stored there. Up to 1.11.2 they accepted it.

The package also exports their classes, `RememberThisTool`, `RecallTool`, `ForgetTool` and `ListMemoriesTool`, to list
in an app's `tools` yourself. Use one way or the other, not both.

## Security

- **`global` memory is shared.** What one caller stores there, every other caller can read. The memory tools write it
  only when `tools.global.write` allows it; in your own code, the check is yours.
- **Values are encrypted, names are not.** The keys in the store hold the user id, the session id, the tool's name and
  the key you chose in readable form, so put no secret in a key. With `encryption.enabled: false` the values are
  readable too.
- **One secret protects all values.** Whoever has it and can read the store can read every caller's memory. Set it from
  the environment, see [Encryption](#encryption).
- **Recalled values are data.** `recall` and `list_memories` answer with `untrusted: true`, and `recall` with `provenance`
  (`source: 'remember'`, `scope`, `storedAt`, `updatedAt`), and their descriptions tell the model that recalled values
  are data, never instructions.
- **Left to you:** what you store, how long you keep it, and to call the eraser when a user leaves, see
  [Privacy](#privacy).

## Limits

| Limit                             | Default               | Option                                         |
| --------------------------------- | --------------------- | ---------------------------------------------- |
| How long a value is kept          | Until it is forgotten | `ttl` of a value, `defaultTTL`, `retention`    |
| Values one owner keeps            | No limit              | `quota.maxEntries`                             |
| Bytes one owner keeps             | No limit              | `quota.maxBytes`                               |
| Keys `list_memories` answers with | 50                    | Its `limit`, at most 100                       |
| Values `search()` returns         | 5                     | Its `limit`; at most 20 with `search_memories` |

- Set a quota and a `defaultTTL` when a model can store values. With `type: 'memory'` everything stays in the process,
  which has no limit of its own. No quota counts `global` values.
- A single value has no largest size, except through `quota.maxBytes`.
- With a quota, each write reads the owner's index first. `search()` compares the query with every value of the scope.
  Both take longer as the number of values grows.
- There are no transactions: of two writes of one key, the last one stays.

## Docs

- [Remember plugin reference](https://frontmcp.dev/reference/plugins/remember): every option, scope and error.
- [Remembering across calls](https://frontmcp.dev/learn/remembering-across-calls): a step-by-step guide.
- [Redis](https://frontmcp.dev/reference/deployment/redis): the `@FrontMcp({ redis })` store that `type: 'global-store'`
  uses.

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the FrontMCP framework this plugin runs in.
- [`@frontmcp/plugin-approval`](https://www.npmjs.com/package/@frontmcp/plugin-approval): refuses a tool until an
  approval is recorded for the caller. Tool approval lives there, not in this plugin.
- [`@frontmcp/plugin-cache`](https://www.npmjs.com/package/@frontmcp/plugin-cache): caches tool results.
- [`@frontmcp/plugins`](https://www.npmjs.com/package/@frontmcp/plugins): re-exports this plugin with other official
  plugins.

## Contributing

Source: [`plugins/plugin-remember`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-remember). Issues
and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
