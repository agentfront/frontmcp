---
name: deploy-to-cloudflare
description: Deploy a FrontMCP server to Cloudflare Workers with KV, D1, and Durable Objects
---

# Deploy a FrontMCP Server to Cloudflare Workers

This skill guides you through deploying a FrontMCP server to Cloudflare Workers.

<Warning>
Cloudflare Workers support is **experimental**. The Express-to-Workers adapter has limitations with streaming, certain middleware, and some response methods. For production Cloudflare deployments, consider using Hono or native Workers APIs.
</Warning>

## When to Use This Skill

### Must Use

- Deploying a FrontMCP server to Cloudflare Workers
- Configuring `wrangler.toml` for a FrontMCP project targeting Cloudflare
- Setting up Workers KV, D1, or Durable Objects storage for an MCP server on Cloudflare

### Recommended

- Evaluating serverless edge deployment options for low-latency MCP endpoints
- Migrating an existing Node.js MCP server to a Cloudflare Workers environment
- Adding a custom domain to a Cloudflare-hosted MCP server

### Skip When

- Deploying to a traditional Node.js server or Docker container -- use `build-for-cli` or `--target node`
- Building a browser-based MCP client -- use `build-for-browser`
- Embedding MCP tools in an existing app without HTTP -- use `build-for-sdk`

> **Decision:** Choose this skill when your deployment target is Cloudflare Workers; otherwise pick the skill that matches your runtime.

## Prerequisites

- A Cloudflare account (https://dash.cloudflare.com)
- Wrangler — `frontmcp create --target cloudflare` adds it as a devDependency, so `npm run deploy` / `npm run dev:worker` use the project-local version. Invoke it directly as `npx wrangler` rather than installing it globally, so the pinned version is the one that runs.
- A built FrontMCP project

## Step 1: Create a Cloudflare-targeted Project

```bash
npx frontmcp create my-app --target cloudflare
```

This generates the project with a `wrangler.toml`, `wrangler` as a devDependency, and `deploy` / `dev:worker` scripts that build first and then run the project-local `wrangler`.

## Step 2: Build for Cloudflare

```bash
frontmcp build --target cloudflare
```

This produces:

```text
dist/cloudflare/
  index.js       # Cloudflare Workers entry (ES Module / Module Worker) — wraps your @FrontMcp server
  main.js        # Your compiled server module (ES Module)
wrangler.toml    # Wrangler configuration (managed keys reconciled on every build)
```

The adapter emits a **Module Worker** (`export default { fetch }`), so the build
compiles with `--module esnext`. The legacy CommonJS `module.exports` shape is
read by Cloudflare as a Service Worker, where `nodejs_compat` cannot externalize
Node builtins and the deploy fails — do not force CommonJS for this target.

wrangler and `@cloudflare/vite-plugin` bundle with the `workerd`, `worker` and `browser` conditions, and `workerd` gives the Worker the Node builds of `@frontmcp/utils`, `@frontmcp/auth` and `@frontmcp/protocol`, which `nodejs_compat` serves. A Worker you bundle yourself (esbuild, Rollup, webpack) must pass `workerd` too: with only `worker` and `browser` it gets the browser builds, which read no environment variables and have no Web-standard MCP transport. Up to 1.10 the `worker` condition selected the Node builds, which also broke browser Web Workers (see `build-for-browser`).

> **Important:** The Cloudflare adapter sets `alwaysWriteConfig: true`, but it rewrites only the keys it manages. `main` is always overwritten (it has to track the build output); `name` and `compatibility_date` are written only when the file does not already declare them; `compatibility_flags` is merged. Hand-edited `[vars]`, `[[kv_namespaces]]`, `[[d1_databases]]`, `[triggers]` and comments survive every build. If `wrangler.toml` and `frontmcp.config` disagree on the worker name, the build keeps the file's value and warns instead of renaming your worker.

## Step 3: Configure wrangler.toml

The build writes this when the file does not exist yet. `nodejs_compat` is **always** emitted — the worker entry is an ES Module that imports `@frontmcp/sdk`'s web-fetch handler, which still transitively pulls in Node builtins (no Express on the Worker), so without the flag the deployed Worker fails to load. `nodejs_compat_populate_process_env` is emitted too, so `[vars]` and secrets are readable as `process.env.*`; add `nodejs_compat_do_not_populate_process_env` to `wrangler.compatibilityFlags` to opt out. The default `compatibility_date` is `2024-11-11`: `nodejs_compat` turns on `nodejs_compat_v2` from `2024-09-23`, and `redis: { provider: 'vercel-kv' }` needs `2024-11-11`. Which Node.js APIs are available still depends on the date, and some (such as `node:http` / `node:https`) need a later one. A `wrangler.toml` that already pins a date keeps it. `main` is `dist/cloudflare/index.js`, or the matching path under `--out-dir` / `deployments[].outDir` (e.g. `build/cloudflare/index.js`). With `metrics.enabled` or `observability` in `@FrontMcp`, install `@frontmcp/observability`: the generated entry imports it and registers it with the SDK, because the Worker's `require()` cannot reach bundled modules.

```toml
name = "frontmcp-worker"
main = "dist/cloudflare/index.js"
compatibility_date = "2024-11-11"
compatibility_flags = ["nodejs_compat", "nodejs_compat_populate_process_env"]
```

`name`, `compatibility_date`, and any extra `compatibilityFlags` come from `frontmcp.config.{ts,js}`'s `deployments` array (`nodejs_compat` is merged in automatically). Example:

```ts
// frontmcp.config.ts
export default {
  deployments: [
    {
      target: 'cloudflare',
      wrangler: {
        name: 'my-worker',
        compatibilityDate: '2025-01-15',
        // Optional — nodejs_compat is always added for you.
        compatibilityFlags: ['nodejs_compat_populate_process_env'],
      },
    },
  ],
};
```

To add KV storage or other bindings, add them to `wrangler.toml` directly — they are preserved across builds:

```toml
name = "my-worker"
main = "dist/cloudflare/index.js"
compatibility_date = "2025-01-15"
compatibility_flags = ["nodejs_compat"]

[[kv_namespaces]]
binding = "FRONTMCP_KV"
id = "your-kv-namespace-id"

[vars]
NODE_ENV = "production"
```

Create the KV namespace via the dashboard or CLI:

```bash
npx wrangler kv:namespace create FRONTMCP_KV
```

Copy the returned `id` into your `wrangler.toml`.

Cloudflare storage: `redis: { provider: 'vercel-kv' }` (the HTTP-based Upstash/Vercel KV client) is accepted by `--target cloudflare`; only TCP `redis` and `sqlite` configs are rejected at build time, since Workers cannot open raw sockets or load native modules.

To use it for sessions, install `@vercel/kv` in the project (the build bundles it into the worker), set `KV_REST_API_URL` / `KV_REST_API_TOKEN` as `[vars]` or secrets, and keep `compatibility_date` at `2024-11-11` or later (the build's default): the Upstash client sends `cache: 'no-store'` on every request, which Workers reject before that date (`The 'cache' field on 'RequestInitializerDict' is not implemented`). The build warns when the date the Worker runs with (the one `wrangler.toml` pins, else `deployments[].wrangler.compatibilityDate`) is earlier. The build accepts the provider when it can read it, either from the evaluated config or written literally as `redis: { provider: 'vercel-kv' }` in `@FrontMcp({...})`; a `redis` whose provider it can read neither way is refused, and the error says so.

The other Vercel KV / Upstash stores load on a Worker too: the skills HTTP cache (`skillsConfig.cache.redis: { provider: 'vercel-kv' }`, which also takes `url` and `token` instead of the `KV_REST_API_*` variables), the `CachePlugin` and `RememberPlugin` Vercel KV stores, and `type: 'upstash'` / auto-detected Upstash storage. Each loads `@vercel/kv` or `@upstash/redis` with a dynamic `import()` the build can bundle, and the Vercel KV ones build their own client with the fetch `cache` mode unset. Up to 1.9.1 they loaded the package with `require()`, which wrangler cannot bundle, so they failed on Workers while sessions worked.

A custom store can use the same loader: `createVercelKvClient()` from `@frontmcp/utils` returns a `@vercel/kv` client with the fetch `cache` mode unset and values read back as stored (no JSON parsing). Its `url` and `token` fall back to `KV_REST_API_URL` / `KV_REST_API_TOKEN`; with neither, it throws `StorageConfigError`.

```ts
import { env } from 'cloudflare:workers';

import { createVercelKvClient } from '@frontmcp/utils';

const kv = await createVercelKvClient<{ get(key: string): Promise<unknown> }>({
  url: env.KV_REST_API_URL,
  token: env.KV_REST_API_TOKEN,
});
const raw = await kv.get('greeting');
```

## Step 4: Configure the Server

```typescript
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ name: 'MyApp' })
class MyApp {}

@FrontMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [MyApp],
  transport: {
    protocol: 'legacy', // preset: 'legacy' | 'modern' | 'stateless-api' | 'full' — see configure-transport
  },
})
class MyServer {}

export default MyServer;
```

> **Note:** The transport schema uses `protocol`, not `type`. The preset string accepts `'legacy'` (default), `'modern'`, `'stateless-api'`, or `'full'`. For granular control, pass an object instead, e.g. `protocol: { sse: true, streamable: true }`. `transport: { type: 'sse' }` will fail Zod validation at startup.

For session storage, use Upstash Redis (HTTP) via `redis: { provider: 'vercel-kv' }` or wire Cloudflare KV directly inside your tools — the SDK does not include a built-in Cloudflare KV provider, and ioredis-style `redis: { ... }` configs are rejected by the Cloudflare adapter at build time (no Node TCP on Workers).

### Secrets, vars and `process.env`

Worker bindings arrive as an argument to `fetch`, not as environment variables. The generated entry copies every **string** binding into `process.env` on the first request (existing values are never overwritten), so ordinary `process.env.MY_API_KEY` reads behave the same on Workers as under `frontmcp dev`. Non-string bindings (KV, D1, R2, Durable Objects) stay on `env`, which the entry forwards to the handler along with `ctx`. Inside a tool, resource, prompt, agent or job, read them with `this.workerEnv` (e.g. `this.workerEnv?.MY_KV as KVNamespace | undefined`) — it is the request's Worker `env` (string bindings included), read-only, and `undefined` where the request carries no `env` (Node/Express, stdio); a job run by `execute_job` reads the `env` of the request that ran it. Work that every caller shares, such as a computed resource's `produce` or a `global` credential's `factory`, runs in no caller's request, and reads the `env` of the request that started it as `new FrontMcpContextStorage().getStore()?.platformEnv`. A direct server embedded in a Durable Object, queue consumer or custom route passes the bindings itself: `create({ workerEnv: env })` (server-wide default), `server.callTool(name, args, { workerEnv: env })` (one call; replaces the default, not merged) or `server.connect({ workerEnv: env })` (one client; `connect(config, { workerEnv: env })` without a server of your own) — kept per request, never copied into `process.env` (up to 1.9.2 a direct server's `workerEnv` was always `undefined`). The `process.env` copy is the generated entry's doing: the SDK never writes `process.env`, so a hand-written entry around `createWebFetchHandler` / `getServerlessHandlerAsync()` does not get it. `NODE_ENV = "production"` set in `wrangler.toml` `[vars]` is read live by the runtime context, so production mode takes effect even though the value reaches `process.env` only on the first request. Wrangler inlines the literal `process.env.NODE_ENV` at build time (`"development"` under `wrangler dev`, `"production"` under `wrangler deploy`, unless the shell sets `NODE_ENV`); FrontMCP reads the `[vars]` value past that, so `this.runtimeContext.env` / `this.isEnv('production')` follow `[vars]` under `wrangler dev` too. A `process.env.NODE_ENV` in your own tool code is still wrangler's constant — read `this.runtimeContext.env`, or run `NODE_ENV=production npx wrangler dev`.

A value read at module-eval time — inside the `@FrontMcp({...})` argument itself — is still `undefined`, because the copy happens on the first request. Read configuration inside `execute()` / `read()`, or rely on `nodejs_compat_populate_process_env` (emitted by default), which populates `process.env` before your module evaluates.

To keep bindings out of `process.env` entirely, add `nodejs_compat_do_not_populate_process_env` to `wrangler.compatibilityFlags`. Cloudflare's flag only suppresses population at module evaluation, so the build also drops the first-request bridge from the generated entry — otherwise it would put back exactly the values you excluded. Every binding is then read from the `env` argument only.

### Required secrets

`NODE_ENV = "production"` in `[vars]` makes this a production deployment, where FrontMCP refuses its development fallbacks:

| Secret               | Required when                                                                                                                                                                               | Failure without it                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MCP_SESSION_SECRET` | in production, with `sessions`, for clients on a protocol version before 2026-07-28: their session ids are encrypted with it. A Worker without `sessions` and 2026-07-28 requests need none | their `initialize` answers `500 {"error":"server_misconfigured","code":"SESSION_SECRET_REQUIRED"}`; with `transport.defaultProtocolVersion: 'legacy'` every request does (the server refuses to start) |
| `JWT_SECRET`         | `auth.mode` is `local` or `remote` (these mint tokens)                                                                                                                                      | the server refuses to start; requests answer `500 {"error":"server_misconfigured","code":"JWT_SECRET_REQUIRED"}`                                                                                       |

```bash
# Only with `sessions`
npx wrangler secret put MCP_SESSION_SECRET   # openssl rand -hex 32

# Only when auth.mode is `local` or `remote`; `public` and `transparent`
# never mint local JWTs and do not read this.
npx wrangler secret put JWT_SECRET           # openssl rand -hex 32
```

**When the server fails to start.** The Worker builds the server on its first request. A failed build is answered, never thrown to the platform, and the error's message is not echoed:

- A configuration fault (missing or weak secret, a startup check, a config the schema refuses): `500 {"error":"server_misconfigured","code":"…"}` — codes `SESSION_SECRET_REQUIRED`, `JWT_SECRET_REQUIRED`, `JWT_SECRET_INVALID`, `SIGNING_KEY_INVALID`, `UNENFORCED_METADATA`, `AUTH_CONFIGURATION_ERROR`, `TOOL_ALIAS_CONFLICT`, `DUPLICATE_PLUGIN`, `DUPLICATE_PLUGIN_ENTRY`, `PLUGIN_CONFIGURED_TWICE`, `CONFIG_INVALID`.
- Anything else (a remote that refused the connection, a package that failed to load): `503 {"error":"server_unavailable","code":"SERVER_START_FAILED"}` with `Retry-After`.

The failure is kept until a retry delay passes (1 s, doubling up to 60 s); the first request after it builds again. The cause is logged once per attempt (`wrangler tail`). Same for `createEdgeMcp()`, `createFetchHandler()` on an edge isolate, and each session Durable Object.

Because `[vars]` reach `process.env`, `npx wrangler dev` sees the same `NODE_ENV=production` the deployment does, so a missing secret fails locally rather than only after a successful deploy.

### Background tasks

Background tasks need a store that outlives a single request and is shared between isolates, which an edge runtime cannot provide in-process. FrontMCP disables them automatically when no distributed store is configured, and the worker serves normally without them — no `tasks: { enabled: false }` opt-out is needed. `tasks: { enabled: true }` without `tasks.redis` fails the build rather than the deployed worker.

### Startup checks

`createFetchHandler()` (and so a Worker) serves every scope at its own path, as the Express host does: each `splitByApp` app and each `standalone` app at `<entryPath>/<appId>`, the server's apps at the entry path. It also serves `http.routes` and channel webhook routes, behind the same `throttle.ipFilter` and `session:verify` checks as the Express host (route paths take literal and `:param` segments); up to 1.9.4 they answered 404.

The server is built on its first request, but the checks the config's metadata settles run when the module evaluates, so `createEdgeMcp` throws and the worker fails to deploy: an `approval` or `featureFlag` field no plugin that reaches the entry enforces (`UnenforcedMetadataError`), `authorities` without the `authorities` option, or an `authorities` rule or profile that checks nothing or names a profile the `authorities` option does not define (`AuthConfigurationError`). A plugin installed on an app reaches only that app's entries, unless one of its hooks is `appliesTo: 'uncovered-apps'` as the built-in approval and feature-flag plugins' are. A tool declared inside an `@Agent` is reached by that agent's plugins, and with `execution.inheritPlugins: true` also by those that reach its app (none with `execution.useToolFlow: false`); an agent's plugins reach nothing else. The remaining checks run when the first request builds the server.

## Step 5: Deploy

```bash
# Preview deployment
npx wrangler dev

# Production deployment
npx wrangler deploy
```

### Custom Domain

Configure a custom domain in the Cloudflare dashboard under **Workers & Pages > your worker > Settings > Domains & Routes**, declare it in `wrangler.toml`, or pass it to the deploy:

```bash
npx wrangler deploy --domain mcp.example.com
```

The `wrangler.toml` form is equivalent and survives across deploys:

```toml
routes = [{ pattern = "mcp.example.com", custom_domain = true }]
```

## Step 6: Verify

```bash
# Health check (FrontMCP serves /healthz by default; /health is a legacy alias)
curl https://frontmcp-worker.your-subdomain.workers.dev/healthz

# Test MCP endpoint
curl -X POST https://frontmcp-worker.your-subdomain.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
```

## Endpoint path, CORS & SSE — config-driven

Two settings name this concept. `transport.http.path` in `frontmcp.config.*` configures the **CLI** (`frontmcp dev`, the inspector, the generated `clients[].url`); `@FrontMcp({ http: { entryPath } })` configures the **server**, and that is what the deployed worker reads. The cloudflare build reconciles them — `transport.http.path` becomes the server's default, an explicit decorator `entryPath` still wins, and the build warns on a mismatch and prints the resolved path (`Server will serve MCP at /mcp`).

The worker's transport is driven by the standard `http` + `transport` config (the same fields the Express host reads), so behaviour is identical on both adapters. The worker serves MCP at **exactly one path** — `http.entryPath` (the worker root `/` when unset) — not a guessed `/` + `/mcp` set. Cloudflare never strips the path before it reaches the worker:

| Clients use                           | `http.entryPath` | `wrangler.toml` route                                                    | Worker serves |
| ------------------------------------- | ---------------- | ------------------------------------------------------------------------ | ------------- |
| `https://mcp.example.com` (subdomain) | omit (`/`)       | `routes = [{ pattern = "mcp.example.com", custom_domain = true }]`       | `/`           |
| `https://example.com/mcp` (path)      | `'/mcp'`         | `routes = [{ pattern = "example.com/mcp*", zone_name = "example.com" }]` | `/mcp`        |

```ts
createEdgeMcp({
  /* …info, apps… */
  http: {
    entryPath: '/mcp', // the ONE path MCP is served at (omit → root '/')
    cors: { origin: true }, // browser MCP clients (e.g. Inspector "Direct" mode); { origin, credentials, maxAge }
  },
  // transport: 'legacy'/'modern' → SSE streaming on POST; 'stateless-api' → buffered JSON.
});
```

- **CORS** ← `http.cors` (`false` disables; a function `origin` is unsupported on the worker — use `true` / string / `string[]`).
- **SSE** ← derived from the transport protocol (streaming under `legacy`/`modern`, buffered JSON under `stateless-api`). The server→client `GET` stream is served only with stateful sessions (below); a stateless worker answers `GET` with `405`.
- A trailing slash is normalized (`/mcp/` matches `/mcp`); `/healthz` + `/readyz` always answer a liveness 200 regardless of `entryPath`.

## Workers Limitations

- **Bundle size**: Workers have a 1 MB compressed / 10 MB uncompressed limit (paid plan: 10 MB / 30 MB). Review dependencies and remove unused packages to reduce bundle size.
- **CPU time**: 10 ms CPU time on free plan, 30 seconds on paid. Long-running operations must be optimized or use Durable Objects.
- **No polling of OpenAPI documents**: the OpenAPI adapter reads the document of its `url` when the server starts in an isolate, and warns that `polling` does not run. Isolates that start later see a change, and a new deploy reads it again.
- **No native modules**: `better-sqlite3` and other native Node.js modules are not available. Use KV, D1, or Upstash Redis for storage, or FrontMCP's SQLite stores in a Durable Object, which run on the object's own SQLite database without `better-sqlite3` (see `setup-sqlite`, "In a Cloudflare Durable Object").
- **Streaming**: Streamable HTTP works, including SSE responses (`POST` with `Accept: text/event-stream`) and, with stateful sessions, the server→client SSE `GET` stream. The worker uses the SDK's `WebStandardStreamableHTTPServerTransport` — which **is** the standard Streamable HTTP transport (the Node `StreamableHTTPServerTransport` is a thin `req`/`res` wrapper over it, so there's one engine). **Server→client notifications** on the standalone `GET` stream require **stateful sessions** — set `sessions: {}` and bind the `SessionDurableObject` (Durable Object) per `Mcp-Session-Id`. Without it the worker is stateless and answers `GET` with `405`, as the spec allows for a server that offers no `GET` stream. A stateless worker also returns no `Mcp-Session-Id` to a session-based (2025-06-18) client; each of its requests is served on its own.

### Stateful sessions (Durable Object)

Set `admitFirst: true` (`sessions: { admitFirst: true }`, or `deployments[].sessions.admitFirst`): an object then opens only
for a signed-in caller, and only session ids the server issued reach one. It is off by default in 1.15, with a warning at startup.

```ts
const mcp = createEdgeMcp({ /* …info, apps… */ http: { entryPath: '/mcp' }, sessions: {} });
export default mcp;
export const FrontMcpSession = mcp.SessionDurableObject;
```

```toml
[[durable_objects.bindings]]
name = "FRONTMCP_SESSIONS"
class_name = "FrontMcpSession"
[[migrations]]
tag = "v1"
new_classes = ["FrontMcpSession"]
# MCP_SESSION_SECRET is required on production isolates that serve session clients
# (Durable Object sessions, protocol before 2026-07-28). Set it as a SECRET, not
# a var — `[vars]` is committed plaintext:
#   npx wrangler secret put MCP_SESSION_SECRET   # openssl rand -hex 32
```

One DO per session holds a persistent transport so the `GET` notification stream stays open and `tools/call` notifications reach it. It runs the **same `http:request` flow** (auth/session:verify/router/audit/metrics + hooks) as the stateless path — so transparent auth returns `401` + `WWW-Authenticate` on the worker too.

A session belongs to the caller that opened it: the `Mcp-Session-Id` only addresses the DO, so the flow's `checkPersistentSessionOwner` stage binds the session to the caller of its first request (verified issuer + subject, plus its tenant when `auth.tenant` is set, else its token) and answers anyone else with `404 Session not found` on `POST`, `GET` and `DELETE`, before every protocol handler (2026-07-28 included). The owner is kept in the DO's `state.storage`, so a DO rebuilt after eviction still refuses strangers. On a public server (anonymous callers, no token) the unguessable session id is the only credential. The owner ends its session with `DELETE`.

OAuth sign-in works on the worker too, including `/oauth/provider/:providerId/callback` (a federated provider's redirect and the federated consent submission): path parameters are matched like Express.

## Storage Options

| Storage       | Use Case                      | Notes                             |
| ------------- | ----------------------------- | --------------------------------- |
| Cloudflare KV | Simple key-value, low write   | Eventually consistent, fast reads |
| Upstash Redis | Sessions, pub/sub, high write | Redis-compatible REST API         |
| Cloudflare D1 | Relational data               | SQLite-based, serverless          |

A Worker with [webhook workflows](../../frontmcp-development/references/create-workflow.md), [webhook channels](../../frontmcp-channels/references/channel-sources.md) with `auth: { type: 'hmac' }` or a signed [events publish endpoint](../../frontmcp-development/references/create-event.md) needs a store for the requests they accepted, or each isolate remembers them on its own and one signed request can take effect several times. It is `redis: { provider: 'vercel-kv' }`, else the store of sign-ins, `deployments[].authStore`, which only `auth.mode` `local` and `remote` use.

## Troubleshooting

| Problem                       | Cause                                          | Solution                                                                                                                                       |
| ----------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker exceeds size limit     | Too many bundled dependencies                  | Review dependencies and remove unused packages to reduce bundle size                                                                           |
| Module format errors          | Worker bundled as a Service Worker             | FrontMCP Cloudflare builds emit an **ES Module Worker** (`export default { fetch }`); `nodejs_compat` requires it. Don't force `type`/CommonJS |
| KV binding errors             | Namespace not created or binding name mismatch | Run `npx wrangler kv:namespace create` and copy the `id` into `wrangler.toml`                                                                  |
| `not available in browser`    | Custom bundle without `workerd`                | Add `workerd` to the bundler's conditions (wrangler adds it)                                                                                   |
| Timeout errors                | CPU time exceeds plan limit                    | Upgrade plan or offload heavy computation to Durable Objects                                                                                   |
| CORS failures on MCP endpoint | Missing CORS headers in Worker response        | `@frontmcp/edge`: pass `cors: { origin: true }` to `createEdgeMcp({...})` (transport-level CORS)                                               |

## Common Patterns

| Pattern            | Correct                                                                            | Incorrect                         | Why                                                                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module format      | ES Module Worker (`main = "dist/cloudflare/index.js"`, `export default { fetch }`) | Service Worker / forced CommonJS  | FrontMCP Cloudflare builds emit an ES Module Worker at this exact path; the build overwrites `wrangler.toml`. `nodejs_compat` requires the Module shape |
| Transport key      | `transport: { protocol: 'modern' }` (or `{ sse: true, streamable: true }`)         | `transport: { type: 'sse' }`      | The schema field is `protocol`; valid presets are `'legacy' \| 'modern' \| 'stateless-api' \| 'full'`, or pass a `ProtocolConfig` object                |
| Storage binding    | `[[kv_namespaces]]` with matching `binding`                                        | Hardcoded KV namespace ID in code | Bindings are injected at runtime by Workers                                                                                                             |
| Compatibility date | Set via `frontmcp.config.deployments[].wrangler.compatibilityDate`                 | Hand-editing `wrangler.toml`      | The build overwrites `wrangler.toml`; config-driven values survive                                                                                      |
| Build command      | `frontmcp build --target cloudflare`                                               | `frontmcp build` (no target)      | Default target is Node.js, not Workers                                                                                                                  |
| Secrets            | `wrangler secret put MY_SECRET`                                                    | Storing secrets in `[vars]`       | `[vars]` are visible in plaintext in the dashboard                                                                                                      |

## Verification Checklist

**Build**

- [ ] `frontmcp build --target cloudflare` completes without errors
- [ ] Bundle size is within Cloudflare plan limits (free: 1 MB compressed)

**Configuration**

- [ ] `wrangler.toml` has correct `name`, `main`, `compatibility_date`, and `compatibility_flags = ["nodejs_compat"]`
- [ ] KV namespace IDs match between dashboard and `wrangler.toml`
- [ ] Secrets are stored via `wrangler secret put`, not in `[vars]`

**Deployment**

- [ ] `npx wrangler dev` serves the MCP endpoint locally
- [ ] `npx wrangler deploy` succeeds without errors
- [ ] Health endpoint responds with 200

**Runtime**

- [ ] `tools/list` JSON-RPC call returns expected tools
- [ ] SSE streaming works end-to-end (if using SSE transport)
- [ ] Custom domain resolves correctly (if configured)

## Examples

| Example                                                                                | Level        | Description                                                                                             |
| -------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
| [`basic-worker-deploy`](../examples/deploy-to-cloudflare/basic-worker-deploy.md)       | Basic        | Deploy a FrontMCP server to Cloudflare Workers with a minimal configuration.                            |
| [`worker-custom-domain`](../examples/deploy-to-cloudflare/worker-custom-domain.md)     | Advanced     | Scaffold a FrontMCP project targeting Cloudflare, configure a custom domain, and verify the deployment. |
| [`worker-with-kv-storage`](../examples/deploy-to-cloudflare/worker-with-kv-storage.md) | Intermediate | Deploy a FrontMCP server to Cloudflare Workers with KV namespace for session and state storage.         |

> See all examples in [`examples/deploy-to-cloudflare/`](../examples/deploy-to-cloudflare/)

## Reference

- **Docs:** <https://frontmcp.dev/reference/deployment#where-it-runs>
- **Related skills:** `build-for-cli`, `build-for-browser`, `build-for-sdk`
