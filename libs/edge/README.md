# @frontmcp/edge

Run a FrontMCP server on Cloudflare Workers from a plain configuration object. The Worker's entry file calls `createEdgeMcp()` with the configuration you'd give `@FrontMcp` and exports what it returns; `wrangler` bundles that file as it is, with no `frontmcp build` step and no `@FrontMcp` class. Compared with `frontmcp build --target cloudflare`, it adds a managed mode that pulls a Skilled OpenAPI bundle, refreshes it from a Cron Trigger, and can take bundles pushed to it. Both can keep sessions in a Durable Object: the build target does it through this package when `frontmcp.config` sets `deployments[].sessions`.

[![npm](https://img.shields.io/npm/v/@frontmcp/edge.svg)](https://www.npmjs.com/package/@frontmcp/edge) [![License](https://img.shields.io/npm/l/@frontmcp/edge.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/edge @frontmcp/sdk
npm install -D wrangler
```

`@frontmcp/sdk` is a peer dependency. `@frontmcp/plugin-skilled-openapi`, which managed mode uses, is an optional peer: install it (`npm install @frontmcp/plugin-skilled-openapi`) only for managed mode, which loads it through `managed.loadPlugin`, so a Worker without `managed` doesn't bundle it. Install with Node.js 24 or later.

## Usage

```ts
// src/worker.ts
import { createEdgeMcp } from '@frontmcp/edge';
import { app, tool, z } from '@frontmcp/sdk';

const searchTickets = tool({
  name: 'search_tickets',
  description: 'Search tickets by title',
  inputSchema: { query: z.string() },
})(async ({ query }) => ({ query, tickets: [{ id: 'T-1', title: 'Cannot log in' }] }));

export default createEdgeMcp({
  info: { name: 'help-desk', version: '1.0.0' },
  apps: [app({ id: 'help-desk', name: 'Help Desk', tools: [searchTickets] })],
  http: { entryPath: '/mcp' },
  auth: { mode: 'public' }, // open to anyone
});
```

```toml
# wrangler.toml
name = "help-desk"
main = "src/worker.ts"
compatibility_date = "2024-09-23"
compatibility_flags = ["nodejs_compat"]
```

```bash
npx wrangler dev      # local
npx wrangler deploy   # ship
```

`nodejs_compat` is required, and so is `apps` (it may be empty when you list `tools` at the top level). A deployed Worker also needs `auth`: without it, every request answers `500` `AUTH_MODE_REQUIRED`. `tool()` and `app()` define tools and apps without decorators; `@Tool` and `@App` classes work too.

What the handler does:

- **It builds the server on the first request**, not when the module loads, since a Worker can't do I/O then, and reuses it afterwards. A failed build answers `500` (a configuration fault) or `503` with `Retry-After`, and is tried again after a delay that doubles from 1 second up to 60.
- **It copies string bindings to `process.env`** on the first request (your `[vars]` and secrets), without replacing values already there. Other bindings, such as a KV namespace, reach tools as `this.workerEnv`.
- **It serves** the server's own MCP endpoint at `http.entryPath` (`/` by default), each `standalone` app (such as `DashboardApp`) and each app of a `splitByApp` server at `<entryPath>/<app id>`, their routes and sign-in pages, `http.routes`, `/healthz`, `/readyz` with `health: { readyz: { enabled: true } }`, and `/metrics` with `metrics: { enabled: true, auth }` once the entry has called `registerOptionalModule('@frontmcp/observability', observability)`. A scrape shows the numbers of the isolate that answers it. An app without an `auth` of its own has the server's.
- **It sends traces and logs to an OTLP collector** with `observability` on, and `@frontmcp/observability` and `@opentelemetry/sdk-trace` handed over in the same way: each request sends its spans to `OTEL_EXPORTER_OTLP_ENDPOINT`, and its log entries to an `otlp` sink, when it ends. The [package's README](https://github.com/agentfront/frontmcp/tree/main/libs/observability#sending-spans-somewhere) shows the entry.
- **Background tasks and jobs** need `runs`: each run then takes a Durable Object of its own, for at most 14 minutes. Set `runs: {}`, `tasks.storage` or `jobs.store` (D1 or a Durable Object), export `mcp.RunDurableObject` as `FrontMcpRun`, bind it as `FRONTMCP_RUNS`, and set `MCP_SESSION_SECRET`. With `sessions` and [`notifications`](#sessions-in-a-durable-object), the status, progress and log lines of a task reach the client on the stream its session has open. Without `runs`, tools run in their call, and a job with `background: true` is refused.
- **On Deno and Bun**, which pass `fetch` a second argument of their own, the handler reads the client IP from it.

## Sessions in a Durable Object

Without `sessions`, the Worker keeps no sessions: each request from a client on a protocol version before 2026-07-28 is served on its own (2026-07-28 needs no session). With `sessions: {}`, each session's requests go to a Durable Object named after the session id, which keeps that session's server and transport between requests. An `initialize` that the Worker admits opens the session, under an id encrypted with `MCP_SESSION_SECRET`; the Worker answers a request with any other id `404` itself. Export the class and bind it:

```ts
// src/worker.ts
import { createEdgeMcp } from '@frontmcp/edge';
import { app, tool, z } from '@frontmcp/sdk';

const searchTickets = tool({
  name: 'search_tickets',
  description: 'Search tickets by title',
  inputSchema: { query: z.string() },
})(async ({ query }) => ({ query, tickets: [] }));

const mcp = createEdgeMcp({
  info: { name: 'help-desk', version: '1.0.0' },
  apps: [app({ id: 'help-desk', name: 'Help Desk', tools: [searchTickets] })],
  http: { entryPath: '/mcp' },
  auth: { mode: 'public' }, // open to anyone
  sessions: {}, // the Durable Object binding defaults to FRONTMCP_SESSIONS; set { binding } to change it
});

export default mcp;
export const FrontMcpSession = mcp.SessionDurableObject;
```

```toml
# wrangler.toml
[[durable_objects.bindings]]
name = "FRONTMCP_SESSIONS"
class_name = "FrontMcpSession"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["FrontMcpSession"]
```

Sessions belong to the server's own endpoint, or to the first app's when the server's own has no app (`splitByApp`, or every app `standalone`). The other endpoints are served without them.

If the binding isn't in `wrangler.toml`, the Worker serves requests without sessions, and a warning at startup names the binding. With `sessions`, a deployed Worker needs the secret `MCP_SESSION_SECRET` for clients on a protocol version before 2026-07-28, in every auth mode: `npx wrangler secret put MCP_SESSION_SECRET`. Without it, their `initialize` answers `500` `SESSION_SECRET_REQUIRED`.

The client's open stream hears of what happens in its own session. With `notifications: {}` it also hears that a resource changed in another session or isolate, and what the background tasks it started do, and `events/stream` carries the events that any isolate publishes. Export `mcp.HubDurableObject` as `FrontMcpHub` and bind it as `FRONTMCP_HUB`, with a migration, as above; without the binding the server does not start.

A session goes on after Cloudflare evicted or redeployed its Durable Object. The object keeps what the session needs in its storage, but no token, and restores it on the owner's next request. The client opens its `GET` stream again; a notification sent in between is lost.

A session without a request or an open stream for `transport.sessions.idleTimeoutMs` (30 minutes by default) is deleted, at the latest after one and a half times that. `transport.sessions.maxSessions` holds for Node servers. On a Worker the idle timeout empties what is left, and `throttle.global` or a rate limiting rule at Cloudflare slows down a caller who opens many sessions.

A production Worker logs three warnings when it starts, on its first request: no `MCP_SESSION_SECRET` while it keeps `sessions` (clients before 2026-07-28 get `500` then, from `initialize` on, and `/readyz` reports it where `health.readyz` turns it on), state that is kept in memory, such as rate-limit counts, with the option that moves it to a store, and an `http.userContent`, which a Worker does not serve. `storage: { memory: 'acknowledged' }` silences the second one. The Worker starts in each case, also with `storage: { memory: 'error' }`.

## Stores on KV, D1 and Durable Objects

The SDK's stores take a `@frontmcp/utils` store, and three of them run on a Worker's own storage. Each finds its binding in the Worker's `env`, which the handler records on every request (`setWorkerBindings(env)`), so the config names only the store:

| Store              | `type`                      | Default binding  | Consistency                                                            | Counters and compare-and-set                                                    | Expiry                                      |
| ------------------ | --------------------------- | ---------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------- |
| One Durable Object | `cloudflare-durable-object` | `FRONTMCP_STORE` | Strong: one instance runs every call, one at a time                    | Atomic                                                                          | Any TTL; expired keys deleted once a minute |
| A D1 database      | `cloudflare-d1`             | `FRONTMCP_DB`    | Strong: every statement runs on the database's primary                 | Atomic: each operation is one SQL statement                                     | Any TTL; expired rows deleted once a minute |
| A KV namespace     | `cloudflare-kv`             | `FRONTMCP_KV`    | Eventual: a write can take 60 seconds or more to reach other locations | None: counters, conditional writes and `ttl()` throw `StorageNotSupportedError` | 60 seconds or more                          |

Which store suits which use:

| What is kept                            | Option                                                                          | Durable Object     | D1  | KV                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------- | ------------------ | --- | ----------------------------------------------------- |
| Sessions                                | `sessions: {}` (the session Durable Object, above)                              | Yes                | No  | No                                                    |
| Pending sign-ins, codes, refresh tokens | `auth.tokenStorage: { adapter }`, or the auth store (`deployments[].authStore`) | Yes                | Yes | No: a code is redeemed once with a compare-and-delete |
| Rate-limit counts and concurrency slots | `throttle.storage`                                                              | Yes (the best fit) | Yes | No: no atomic counter                                 |
| `authProviders` credentials             | `authProvidersVault.storage: { adapter }`                                       | Yes                | Yes | No: a refresh takes a lock                            |
| Remember                                | `RememberPlugin.init({ type: 'storage', storage })`                             | Yes                | Yes | Yes, when a stale read is acceptable                  |
| Cached tool results                     | `CachePlugin.init({ type: 'storage', storage })`                                | Yes                | Yes | Yes (the best fit)                                    |

```ts
// src/main.ts, built with frontmcp build --target cloudflare
import { CloudflareD1StorageAdapter, CloudflareDurableObjectStorageAdapter } from '@frontmcp/edge';
import CachePlugin from '@frontmcp/plugin-cache';
import RememberPlugin from '@frontmcp/plugin-remember';
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'help-desk', version: '1.0.0' },
  apps: [HelpDeskApp],
  auth: { mode: 'local', tokenStorage: { adapter: new CloudflareDurableObjectStorageAdapter() } },
  authProvidersVault: { providers: [github], storage: { adapter: new CloudflareD1StorageAdapter() } },
  throttle: { enabled: true, storage: { type: 'cloudflare-durable-object' } },
  plugins: [
    RememberPlugin.init({ type: 'storage', storage: { type: 'cloudflare-d1' } }),
    CachePlugin.init({ type: 'storage', storage: { type: 'cloudflare-kv' } }),
  ],
})
export default class HelpDesk {}
```

```js
// frontmcp.config.js: the build writes the three bindings into wrangler.toml and exports the store's class
module.exports = {
  name: 'help-desk',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', storage: { kv: {}, d1: {}, durableObject: {} } }],
};
```

```toml
# wrangler.toml, as the build writes it
[[durable_objects.bindings]]
name = "FRONTMCP_STORE"
class_name = "FrontMcpStore"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["FrontMcpStore"]

[[kv_namespaces]]
binding = "FRONTMCP_KV"

[[d1_databases]]
binding = "FRONTMCP_DB"
database_name = "frontmcp"
```

- **Ids.** `storage.kv.id` and `storage.d1.databaseId` name existing resources; left out, wrangler creates them on the first deploy. `binding`, `databaseName` and the Durable Object's `className` change the defaults.
- **The D1 table** (`frontmcp_kv`, or `cloudflareD1: { table }`) is created on first use; no migration is needed. The adapter doesn't use D1's Sessions API, so every query goes to the primary, also with read replication on.
- **One Durable Object instance** serves every call of a store, which keeps it simple and atomic but caps it near Cloudflare's limit for one object (about 1,000 requests a second). Split heavy stores with `cloudflareDurableObject: { name }`, or move them to D1.
- **Other bindings.** `{ binding: 'NAME' }` in `cloudflareKv`, `cloudflareD1` or `cloudflareDurableObject` reads another binding; `{ namespace }` / `{ database }` take the binding object itself.
- **With `createEdgeMcp()`**, export `mcp.StorageDurableObject` and declare the bindings in `wrangler.toml` yourself.
- **Outside a Worker request**, a store reads the `env` last recorded; call `setWorkerBindings(env)` first in a queue consumer or a Cron handler of your own.

## Work that no request starts

Nothing runs in a Worker between requests. With `clock`, a Cron Trigger calls the Worker's `scheduled()`, and each call does what is due: the server's duties, the runs of scheduled workflows (they need `runs` too), webhook deliveries of events that are due again, the end of expired event subscriptions, and the end of job runs whose isolate stopped.

```ts
const mcp = createEdgeMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [MyApp],
  clock: { store: { type: 'cloudflare-d1' } }, // or 'cloudflare-durable-object'
});

export default mcp;
```

```toml
# wrangler.toml
[triggers]
crons = ["* * * * *"] # the expression of clock.cron, whose default this is
```

The store keeps which work was taken, so two calls at once do nothing twice. A duty may run 14 minutes. Work that fails is logged, holds no other up, and makes the call count as failed. `/readyz` shows the time of the last call. Use Cloudflare's paid plan: the free one gives a call 10 ms of CPU, so Cloudflare may end it before its work is done.

Next to `managed`, give the bundle's refresh a trigger with an expression of its own: the clock answers only the one in `clock.cron`.

## Managed mode

`managed` pulls a signed [Skilled OpenAPI](https://frontmcp.dev/reference/plugins/skilled-openapi) bundle (OpenAPI specs compiled into MCP skills and tools) from a bundle server, and serves it next to your apps, so the server's capabilities change without a redeploy. A Worker has no timers between requests, so the bundle is refreshed by a Cron Trigger, which calls the returned `scheduled()` handler:

```ts
// src/worker.ts
import { env } from 'cloudflare:workers';

import { createEdgeMcp, kvBundleCacheFromEnv } from '@frontmcp/edge';

export default createEdgeMcp({
  info: { name: 'billing', version: '1.0.0' },
  apps: [],
  http: { entryPath: '/mcp' },
  auth: {
    mode: 'transparent',
    provider: 'https://auth.example.com',
    expectedAudience: 'https://billing.example.com/mcp',
  },
  managed: {
    loadPlugin: () => import('@frontmcp/plugin-skilled-openapi'),
    endpoint: 'https://bundles.example.com/v1/bundles/billing',
    authToken: env.BUNDLE_PULL_TOKEN,
    expectedAudience: 'billing-prod',
    jwksUrl: 'https://bundles.example.com/.well-known/jwks.json',
    expectedIssuer: 'https://bundles.example.com',
    trustedKeys: [{ keyId: 'billing-2026-11', alg: 'EdDSA', publicKeyPem: env.BUNDLE_SIGNING_KEY }],
    cache: kvBundleCacheFromEnv('BUNDLE_CACHE'),
  },
});
```

```toml
# wrangler.toml
[[kv_namespaces]]
binding = "BUNDLE_CACHE"
id = "<your KV namespace id>"

[triggers]
crons = ["*/5 * * * *"]
```

`loadPlugin` loads `@frontmcp/plugin-skilled-openapi` (`npm install @frontmcp/plugin-skilled-openapi`) on the first request or Cron run. Since the `import()` is in your Worker's entry, only a managed Worker's bundle holds the plugin; a Worker without `managed` is about 2.3 MB smaller than it was up to 1.15. Without `loadPlugin`, `createEdgeMcp()` throws where it is called (BC2-165).

`BUNDLE_PULL_TOKEN` is a secret (`npx wrangler secret put BUNDLE_PULL_TOKEN`). The configuration is evaluated when the module loads, so read the secret from the `env` that `cloudflare:workers` exports, not from a request.

`BUNDLE_SIGNING_KEY` is the PEM of the public key the bundle server signs bundles with, and `keyId` is the key id its bundles name. It isn't secret: a `[vars]` entry in `wrangler.toml` will do. The keys at `jwksUrl` verify only the pull token, not the bundle, so without `trustedKeys` every bundle is refused with `unknown signing keyId` and the Worker serves no skills. Up to 1.11.2 this example left `trustedKeys` out.

| Field                                                | Description                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `loadPlugin`                                         | `() => import('@frontmcp/plugin-skilled-openapi')`: required, see below                        |
| `endpoint`                                           | HTTPS URL that serves the signed bundle                                                        |
| `authToken`                                          | The token the bundle server issued for this server                                             |
| `expectedAudience`, `jwksUrl`, `expectedIssuer`      | How the bundle server's tokens are verified                                                    |
| `trustedKeys`                                        | The public keys bundles are signed with: `{ keyId, alg: 'RS256' \| 'EdDSA', publicKeyPem }`    |
| `cache`                                              | Keeps the last bundle applied: `kvBundleCacheFromEnv('BINDING')`, or a store of your own       |
| `enableWebhook`                                      | Also take bundles pushed to `POST /__skilled_openapi/push`, as below                           |
| `requirePushBodyDigest`                              | Refuse a push token without a `body_sha256` claim, as below. Default `false`                   |
| `pushReplay`                                         | Where pushed tokens' `jti`s are kept: `{ binding }` (default `FRONTMCP_PUSH_REPLAY`), as below |
| `allowRollback`                                      | Apply a pulled or pushed bundle older than the one being served, as below. Default `false`     |
| `requireSignature`, `dev`, `credentials`, `outbound` | Passed to the Skilled OpenAPI plugin. `dev` skips signature checks: never use it in production |
| `confirm`                                            | Actions that ask the user before their request, as the plugin's `confirm`; see below           |
| `pollIntervalMs`, `bundleCacheDir`                   | Ignored on a Worker, which has no timers or file system                                        |

A Cron run ends once the bundle it pulled is applied and kept in `cache`, also when it is the first event an isolate gets: it then starts the bundle sync, whose first pull is the run's pull. A bundle that fails its signature or its other checks is not applied and not kept, so a cold start that can't reach the bundle server serves the last bundle the Worker applied.

Bundles only move forward: a pulled or pushed bundle older than the one the isolate serves is not applied and not kept, so a validly signed old bundle can't roll the Worker back. Two semver versions compare by semver; the same version (re-signed), or versions that aren't both semver, compare by `generatedAt`. To roll back, publish the earlier content under a newer version, or set `allowRollback: true`. An isolate that starts has no bundle served yet, so the cached bundle stands in for it: the isolate serves the cached bundle when its pull fails, when the pulled bundle is refused, or when it is older than the cached one (without `allowRollback`), so a stale CDN or a rolled-back origin can't take a new isolate back. Serving the cached bundle never writes it back to `cache`. Up to 1.11.0 a new isolate served whatever it pulled, served nothing when that bundle was refused, and rewrote the cache entry on an offline start.

A Cron run fails (`scheduled()` throws, so Cloudflare logs the run as an exception and counts it as a failed invocation) when its sync leaves an older bundle serving:

- **The bundle it pulled was not applied**: its signature or its other checks failed, or it is older than the one served. The error names it: `[frontmcp/edge] Cron refresh: bundle billing@4.2.0 was not applied: digest mismatch (...)`. When the run started the isolate, which then serves the cached bundle, it says `was not applied, so the cached bundle serves: older than the cached bundle billing@4.3.0 (...)`.
- **The pull failed**: `[frontmcp/edge] Cron refresh: the bundle pull failed: pull responded 503`. When the run started the isolate, which then serves the cached bundle, it says `the bundle pull failed, so the cached bundle serves`. A pull that failed on its token names the check: `the bundle pull failed (token check: expired): ...`, as `lastSync.tokenFailure` does in `/readyz`.

Up to 1.11.0, such a run reported success. A run whose pull applies a bundle, or pulls the one served, succeeds.

`/readyz` says the same, once `health: { readyz: { enabled: true } }` turns it on (it is off on a Worker by default). While the last sync was refused or failed, its `skilled-openapi` check is `degraded`, with `details: { state: 'stale', bundleId, bundleVersion, lastSync }`: the bundle served, and the refusal or failure with its reason and time. The Worker stays ready, since it serves the last good bundle. Each isolate answers for its own bundle and syncs. The details appear outside production, or with `health.includeDetails: true`.

Each operation call checks the API's host first: on a Worker, `node:dns` resolves it over DNS over HTTPS, so the host must resolve publicly.

`confirm` names the actions that ask the user before their request, by HTTP method, tag or operationId, as the Skilled OpenAPI plugin's [`confirm` option](https://frontmcp.dev/reference/plugins/skilled-openapi) does: `confirm: { methods: ['DELETE'] }`. The plugin checks it, so an invalid value refuses to start (`500 CONFIG_INVALID`, and the log names the field). The question is an MCP elicitation, which the server asks only with `elicitation: { enabled: true }`: a client on MCP 2026-07-28 that declares elicitation gets it in the result of its call, and the request goes out once the user confirms. Without that setting, or for a client that can't be asked, an action `confirm` names is refused, `the user's confirmation is needed for voidInvoice, and this server can't ask for it: elicitation is disabled; nothing was sent`, or with `whenUnsupported: 'allow'` runs without asking. `load_skill` marks it with `asksForConfirmation: true`, and the audit log records what the confirmation came to. Up to 1.11.0 managed mode had no `confirm`, so every action ran without asking.

### Pushed bundles

With `enableWebhook: true`, the bundle server can push a new bundle instead of waiting for the next Cron run:

```http
POST /__skilled_openapi/push
Authorization: Bearer <JWT>
Content-Type: application/json

{ "schemaVersion": 1, "bundleId": "billing", "version": "4.2.0", ..., "integrity": { ... } }
```

- **The token** is checked as `authToken` is (signed by a key at `jwksUrl`, `iss` equal to `expectedIssuer`, `aud` including `expectedAudience`, not expired). It must also carry a `jti` of 8 or more characters that no push used, and an `iat` within five minutes, so the pull token, issued long before, can't push.
- **The token's `body_sha256` claim** binds it to the body: the base64url SHA-256, without padding, of the exact bytes of the request body (not the bundle's `integrity.digest`). The Worker hashes the bytes it received; any other body answers `401`, and the log says `push refused (body_mismatch)`. The refused token's `jti` stays unused, so the push it was issued for still applies. Without the claim, a token captured within its five minutes could carry any other bundle the bundle server signed for this Worker. A token without it is accepted, with one warning per isolate, so a bundle server that doesn't set it yet keeps working; `requirePushBodyDigest: true` refuses it. `pushBodyDigest(body)` and `PUSH_BODY_DIGEST_CLAIM` from `@frontmcp/skill-bundles` compute the claim for a sender.
- **The body** is the bundle as JSON, checked as a pulled bundle is: its schema, then its signature against `trustedKeys` (unless `requireSignature: false`).
- **It is applied**, unless it is older than the bundle being served, after the first pull and after any bundle already queued, so a push and a Cron run never apply at once, and then kept in `cache`.

| Status | Body                                                                                                      |
| ------ | --------------------------------------------------------------------------------------------------------- |
| `200`  | `{ "applied": true, "bundleId", "bundleVersion" }`                                                        |
| `400`  | `{ "error": "invalid_bundle" }`: the body is not a bundle                                                 |
| `401`  | `{ "error": "invalid_token" }`, with `WWW-Authenticate: Bearer error="invalid_token"`                     |
| `409`  | `{ "error": "push_replayed" }`: a push already used this token                                            |
| `409`  | `{ "error": "bundle_outdated" }`: the bundle is older than the one being served, which stays              |
| `422`  | `{ "error": "bundle_not_applied" }`: the signature or the bundle's checks failed; the served bundle stays |
| `503`  | `{ "error": "temporarily_unavailable" }`: the JWKS could not be read, or the `jti` could not be recorded  |

A refused token answers the same `401` whatever check refused it. Only the log names it: `[saas-source] push refused (wrong_issuer): ...`, or `bundle push not checked (jwks_unavailable): ...` for a `503`.

The endpoint is a hookable flow, `skilled-openapi:bundle-push`, behind the same IP filter and rate limit as the server's other HTTP flows.

The `jti`s are kept in a Durable Object that every isolate and replica of the Worker reaches, so a push replayed to another isolate is refused too. (KV can't do this: it is eventually consistent, so two isolates could both read a `jti` as unused.) Export the class and bind it:

```ts
// src/worker.ts
const mcp = createEdgeMcp({
  // ...
  managed: { /* ... */ enableWebhook: true }, // the binding defaults to FRONTMCP_PUSH_REPLAY; set pushReplay: { binding } to change it
});

export default mcp;
export const FrontMcpPushReplay = mcp.PushReplayDurableObject;
```

```toml
# wrangler.toml
[[durable_objects.bindings]]
name = "FRONTMCP_PUSH_REPLAY"
class_name = "FrontMcpPushReplay"

[[migrations]]
tag = "v1" # or the next tag, when wrangler.toml already has migrations
new_sqlite_classes = ["FrontMcpPushReplay"]
```

- **One object per audience** keeps the `jti`s, named after `expectedAudience`. Each `jti` is kept until its token's `iat` is five minutes old, and dropped after that.
- **Without the binding**, every push answers `503 temporarily_unavailable`, and the log names the missing binding. Pulls and Cron runs are not affected. Up to 1.11.0, the `jti`s were kept in each isolate's memory, which isolates don't share.
- **On Deno or Bun**, set `pushReplay` to a function of `env` that returns a store, `{ claim(key, ttlMs) }`: it resolves `true` when it recorded `key`, `false` when `key` is already recorded, and throws when it can't tell. A push is refused when it throws.

## API

### `createEdgeMcp(config)`

`config` is what `@FrontMcp` takes (`info`, `apps`, `tools`, `http`, `auth`, ...), plus:

| Field           | Type                                                | Description                                                                                                                                 |
| --------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions`      | `{ binding? }`                                      | Keep each session in a Durable Object, bound under `binding` (default `FRONTMCP_SESSIONS`)                                                  |
| `runs`          | `{ binding? }`                                      | Run each background task and job in a Durable Object, bound under `binding` (default `FRONTMCP_RUNS`)                                       |
| `notifications` | `{ binding? }`                                      | Tell open streams what happens in other isolates and Durable Objects, over the one bound under `binding` (default `FRONTMCP_HUB`)           |
| `clock`         | `{ store, cron? }`                                  | Do the work that no request starts when a Cron Trigger calls, as above                                                                      |
| `managed`       | `ManagedEdgeOptions`                                | Pull a Skilled OpenAPI bundle, as above                                                                                                     |
| `skillIndex`    | `{ binding?, ttlSeconds? }`, or a function of `env` | Keep the skills' search index in a KV namespace (default binding `FRONTMCP_SKILL_INDEX`), so a cold start reads it instead of rebuilding it |

The server never listens: `createEdgeMcp()` sets `serve: false`. Configuration faults that can be found without building the server, such as `approval` or `featureFlag` metadata no plugin enforces, throw when the module is evaluated, so the Worker fails to deploy.

It returns:

| Member                          | Description                                                                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `fetch(request, env?, ctx?)`    | The Worker's request handler                                                                                                        |
| `SessionDurableObject`          | The Durable Object class for `sessions`. Export it only when you use it                                                             |
| `RunDurableObject`              | The Durable Object class for `runs`                                                                                                 |
| `HubDurableObject`              | The Durable Object class for `notifications`                                                                                        |
| `PushReplayDurableObject`       | The Durable Object class for `managed.enableWebhook`, as above                                                                      |
| `scheduled(event?, env?, ctx?)` | With `managed` or `clock` only: the Cron Trigger handler. It pulls the bundle, or does the clock's work, and throws when that fails |
| `StorageDurableObject`          | The Durable Object class of the `cloudflare-durable-object` store, as above                                                         |

### `createDecoratedWorker(options)`

What `frontmcp build --target cloudflare` puts in `index.js` when `frontmcp.config` sets `deployments[].sessions`, `deployments[].authStore`, `deployments[].clock` or `deployments[].storage`. It serves the `@FrontMcp` server the entry imported, as the build's own entry does, records each request's `env` before the server is built, and returns `fetch`, `SessionDurableObject`, `AuthStoreDurableObject` and `StorageDurableObject`.

| Option          | Type               | Description                                                                                                                                                     |
| --------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions`      | `{ binding? }`     | Keep each session in a Durable Object (default binding `FRONTMCP_SESSIONS`)                                                                                     |
| `authStore`     | `{ binding? }`     | Keep `local` and `remote` auth's pending sign-ins, codes and refresh tokens in one Durable Object every isolate reaches (default binding `FRONTMCP_AUTH_STORE`) |
| `runs`          | `{ binding? }`     | Run each background task and job in a Durable Object (default binding `FRONTMCP_RUNS`)                                                                          |
| `notifications` | `{ binding? }`     | Tell open streams what happens in other isolates and Durable Objects (default binding `FRONTMCP_HUB`)                                                           |
| `clock`         | `{ store, cron? }` | Do the work that no request starts when `scheduled()` is called, which the Worker then has too                                                                  |
| `bridgeEnv`     | `(env) => void`    | Copies the Worker's string bindings into `process.env` inside the Durable Objects                                                                               |

The auth store is used only when `@FrontMcp` doesn't set `auth.tokenStorage` itself. Set `JWT_SECRET` as a secret too, so every isolate signs and checks tokens with the same key.

Other exports: `StorageDurableObject`, `CloudflareKvStorageAdapter`, `CloudflareD1StorageAdapter`, `CloudflareDurableObjectStorageAdapter` and `setWorkerBindings` (from `@frontmcp/utils`), `kvBundleCacheFromEnv`, `createKvBundleCache`, `kvSkillIndexCacheFromEnv`, `createKvSkillIndexCache`, `buildManagedOpenApiPluginOptions`, and the `EdgeMcp`, `EdgeMcpConfig`, `ManagedEdgeOptions`, `EdgePushReplayStore` and `EdgePushReplayStoreFactory` types.

## Docs

- [`@frontmcp/edge` reference](https://frontmcp.dev/reference/deployment/edge): `createEdgeMcp()` in full, sessions, managed mode, and how it compares with the cloudflare build target
- [Cloudflare Workers](https://frontmcp.dev/reference/deployment/cloudflare-workers): the `frontmcp build --target cloudflare` alternative, and bindings in tools
- [Skilled OpenAPI plugin](https://frontmcp.dev/reference/plugins/skilled-openapi): the bundles managed mode serves

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework; `createEdgeMcp()` takes its configuration
- [`@frontmcp/plugin-skilled-openapi`](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi): pulls and verifies the bundles in managed mode
- [`frontmcp`](https://www.npmjs.com/package/frontmcp): the CLI, whose `build --target cloudflare` is the other way to run on Workers

## Contributing

Source: [`libs/edge`](https://github.com/agentfront/frontmcp/tree/main/libs/edge). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
