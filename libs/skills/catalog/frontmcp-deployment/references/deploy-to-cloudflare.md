---
name: deploy-to-cloudflare
description: Deploy a FrontMCP server to Cloudflare Workers with KV, D1, and Durable Objects
---

# Deploy a FrontMCP Server to Cloudflare Workers

This skill guides you through deploying a FrontMCP server to Cloudflare Workers.

`--target cloudflare` is a stable build target since 2.0. The Worker runs FrontMCP's Web-standard fetch handler (no Express), keeps sessions and sign-in state in Durable Objects, and keeps rate limits, credentials, Remember and the cache in the Worker's own KV, D1 and Durable Object storage. Every release is checked against a real deploy. The build prints a link to this guide, and warns only about a config that fails or degrades on Workers, such as `local` or `remote` auth without a shared store for its sign-ins. The platform's own limits still apply: see [Workers Limitations](#workers-limitations).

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

This generates the project with a `wrangler.toml`, `wrangler` as a devDependency, `@frontmcp/edge`, `deploy` / `dev:worker` scripts that build first and then run the project-local `wrangler`, and sessions on: `frontmcp.config.ts` sets `deployments[].sessions: {}`, so each MCP session is kept in a Durable Object (see [Stateful sessions](#stateful-sessions-durable-object)). The project answers every client in `wrangler dev` at once: `.dev.vars`, which git ignores, has a random `MCP_SESSION_SECRET` for it. The deployed Worker needs its own: set it with `npx wrangler secret put MCP_SESSION_SECRET` before you deploy, or most clients are refused at their first request.

## Step 2: Build for Cloudflare

```bash
frontmcp build --target cloudflare
```

This produces:

```text
dist/cloudflare/
  index.js       # Cloudflare Workers entry (ES Module / Module Worker) — wraps your @FrontMcp server
  main.js        # Your compiled server module (ES Module)
  serverless-setup.js  # Settings the entry applies before your module loads
  frontmcp-files.js    # The widget, page and skill files your server names, if any
wrangler.toml    # Wrangler configuration (managed keys reconciled on every build)
```

The adapter emits a **Module Worker** (`export default { fetch }`), so the build
compiles with `--module esnext`. The legacy CommonJS `module.exports` shape is
read by Cloudflare as a Service Worker, where `nodejs_compat` cannot externalize
Node builtins and the deploy fails — do not force CommonJS for this target.

wrangler and `@cloudflare/vite-plugin` bundle with the `workerd`, `worker` and `browser` conditions, and `workerd` gives the Worker the Node builds of `@frontmcp/utils`, `@frontmcp/auth` and `@frontmcp/protocol`, which `nodejs_compat` serves. A Worker you bundle yourself (esbuild, Rollup, webpack) must pass `workerd` too: with only `worker` and `browser` it gets the browser builds, which read no environment variables and have no Web-standard MCP transport. Up to 1.10 the `worker` condition selected the Node builds, which also broke browser Web Workers (see `build-for-browser`).

> **Important:** The Cloudflare adapter sets `alwaysWriteConfig: true`, but it rewrites only the keys it manages. `main` is always overwritten (it has to track the build output); `name` and `compatibility_date` are written only when the file does not already declare them; `compatibility_flags` is merged. Hand-edited `[vars]`, `[[kv_namespaces]]`, `[[d1_databases]]`, `[triggers]` and comments survive every build. If `wrangler.toml` and `frontmcp.config` disagree on the worker name, the build keeps the file's value and warns instead of renaming your worker.

### Widget, page and skill files

A Worker has no file system and can't run esbuild. The build therefore puts into the Worker what your server reads from files on Node.js:

- the `.tsx` / `.jsx` widget of each tool with `ui.template: { file }`, compiled, with the files it imports
- the `.tsx` / `.jsx` page of each `auth.ui` slot, compiled. The browser loads what a page imports, as on Node.js, so none of it is in the Worker
- the files of each skill: its `SKILL.md` or instructions file, and its references, examples, scripts and assets

Write the paths as for Node.js: `fileURLToPath(new URL('./chart.widget.tsx', import.meta.url))`, or a path from the project folder. This works with every `compatibility_date`. A path made with `process.cwd()` doesn't. For a server that names files, the build writes each module's path below `/frontmcp-project` in place of `import.meta.url`, `__dirname` and `__filename`, in your own modules only.

To learn which files the server names, the build starts it once, as it does for `frontmcp.manifest.json`, and with `--no-manifest` too when your own code names files. That start runs your modules, your providers and `onBootstrap()`. It opens no port and runs no `onReady()`, duty or job, and it ends after 60 seconds. It asks remote apps and URLs for what they serve, such as the tools of a remote app or an OpenAPI document, so the build needs the network for them (see `build-manifest`). It needs no `JWT_SECRET`: without one, the build starts the server with a random stand-in, so `onBootstrap()` must not write anything signed. If the server can't start, for example without another environment variable it needs, the build warns, bundles no files and goes on.

The output lists each bundled file with its size. For each file it leaves out, it names the tool, page or skill and the reason:

```text
[build] not bundled for skill "main:review": src/skills/review/.env is named like a secret.
[build] bundled the files the server names, 241.5 kB:
  src/chart.widget.tsx (widget, React from the CDN): 9.0 kB
  src/chart.widget.tsx (widget, React in the page): 232.3 kB
  src/skills/review/SKILL.md (skill): 0.2 kB
```

- **Left out**: files outside the project folder, files behind a link that leaves it, and files or folders named like a secret (`.env`, `.envrc`, `*.pem`, `*.key`, `*.tfstate`, `.npmrc`, `credentials.json`, `secrets/`).
- **What a widget may import**: files of the project, and files of a package, either installed in `node_modules` or a workspace package of the same monorepo that the project's `package.json` names. A widget that takes in any other file is left out, and so is one that takes in a file named like a secret. Where the file is decides, not how the import is written: a path alias of `tsconfig.json` that leads to a workspace package needs that package in `dependencies`.
- **Missing in the Worker**: a call of a tool whose widget was left out succeeds without the page, and the log names the widget. An `auth.ui` page that was left out leaves the built-in page in its place.
- **Packages that name files**: the tools, skills and pages of an installed package bring no files of their own. The output names the package and each file. Copy the file into your project and name it in your own code. With `--no-manifest`, the build looks for them only when your own code names files too.
- **Text from a URL**: the build reads a skill with `instructions: { url }` to find its files. If the URL doesn't answer, the output says that the skill was not checked, and none of its files is bundled.
- **Not covered**: tools registered while the server runs, and relative paths in a declaration called under another name. Call `skill()`, `skillDir()`, `@Skill`, `@App` and `@FrontMcp` by these names. They may come from `@frontmcp/sdk`, from `import * as frontmcp`, or from a module of yours that exports them again, but `export { skill as makeSkill }` hides one from the build.
- **Two copies**: a widget without `ui.resourceMode` is bundled with React in the page (for Claude) and with React from the CDN. Set `resourceMode` to bundle one.

## Step 3: Configure wrangler.toml

The build writes this when the file does not exist yet. `nodejs_compat` is **always** emitted — the worker entry is an ES Module that imports `@frontmcp/sdk`'s web-fetch handler, which still transitively pulls in Node builtins (no Express on the Worker), so without the flag the deployed Worker fails to load. `nodejs_compat_populate_process_env` is emitted too, so `[vars]` and secrets are readable as `process.env.*`; add `nodejs_compat_do_not_populate_process_env` to `wrangler.compatibilityFlags` to opt out. The default `compatibility_date` is `2024-11-11`: `nodejs_compat` turns on `nodejs_compat_v2` from `2024-09-23`, and `redis: { provider: 'upstash' }` needs `2024-11-11`. Which Node.js APIs are available still depends on the date, and some (such as `node:http` / `node:https`) need a later one. A `wrangler.toml` that already pins a date keeps it. `main` is `dist/cloudflare/index.js`, or the matching path under `--out-dir` / `deployments[].outDir` (e.g. `build/cloudflare/index.js`). With `metrics.enabled` or `observability` in `@FrontMcp`, install `@frontmcp/observability`: the generated entry imports it and registers it with the SDK, because the Worker's `require()` cannot reach bundled modules.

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
  name: 'my-worker',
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

For FrontMCP's own stores on KV, D1 and a Durable Object, list them in `deployments[].storage` and the build writes their bindings (see [Cloudflare stores](#cloudflare-stores-kv-d1-durable-objects)). To add other bindings, add them to `wrangler.toml` directly — they are preserved across builds:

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
npx wrangler kv namespace create FRONTMCP_KV
```

Copy the returned `id` into your `wrangler.toml`.

Cloudflare storage: `redis: { provider: 'upstash' }` (the HTTP-based Upstash client) is accepted by `--target cloudflare`; only TCP `redis` and `sqlite` configs are rejected at build time, since Workers cannot open raw sockets or load native modules.

It keeps no MCP sessions: those live in the session Durable Object only. To use it, install `@upstash/redis` in the project (the build bundles it into the worker), set `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` as `[vars]` or secrets, and keep `compatibility_date` at `2024-11-11` or later (the build's default): the Upstash client sends `cache: 'no-store'` on every request, which Workers reject before that date (`The 'cache' field on 'RequestInitializerDict' is not implemented`). The build warns when the date the Worker runs with (the one `wrangler.toml` pins, else `deployments[].wrangler.compatibilityDate`) is earlier. The build accepts the provider when it can read it, either from the evaluated config or written literally as `redis: { provider: 'upstash' }` in `@FrontMcp({...})`; a `redis` whose provider it can read neither way is refused, and the error says so.

The other Upstash stores load on a Worker too: the skills HTTP cache (`skillsConfig.cache.redis: { provider: 'upstash' }`, which also takes `url` and `token` instead of the `UPSTASH_REDIS_REST_*` variables), the `CachePlugin` and `RememberPlugin` Upstash stores, and `type: 'upstash'` / auto-detected Upstash storage. Each loads `@upstash/redis` with a dynamic `import()` the build can bundle.

A custom store can use the same loader: `createUpstashClient()` from `@frontmcp/utils` returns an `@upstash/redis` client that reads values back as stored (no JSON parsing). Its `url` and `token` fall back to `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`; with neither, it throws `StorageConfigError`.

```ts
import { env } from 'cloudflare:workers';

import { createUpstashClient } from '@frontmcp/utils';

const kv = await createUpstashClient<{ get(key: string): Promise<unknown> }>({
  url: env.UPSTASH_REDIS_REST_URL,
  token: env.UPSTASH_REDIS_REST_TOKEN,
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
  auth: { mode: 'public' }, // open to anyone; see configure-auth-modes for the others
  transport: {
    protocol: 'legacy', // preset: 'legacy' | 'modern' | 'stateless-api' | 'full' — see configure-transport
  },
})
class MyServer {}

export default MyServer;
```

> **Note:** A deployed Worker is in production, where a server without `auth` refuses to start: every request answers `500` with the code `AUTH_MODE_REQUIRED`.

> **Note:** The transport schema uses `protocol`, not `type`. The preset string accepts `'legacy'` (default), `'modern'`, `'stateless-api'`, or `'full'`. For granular control, pass an object instead, e.g. `protocol: { sse: true, streamable: true }`. `transport: { type: 'sse' }` will fail Zod validation at startup.

Keep sessions in the session Durable Object (`deployments[].sessions`), and the other state in the Cloudflare stores below (`deployments[].storage`), or in Upstash Redis over HTTP (`redis: { provider: 'upstash' }`). ioredis-style `redis: { ... }` configs are rejected by the Cloudflare adapter at build time (no Node TCP on Workers).

### Secrets, vars and `process.env`

Worker bindings arrive as an argument to `fetch`, not as environment variables. The generated entry copies every **string** binding into `process.env` on the first request (existing values are never overwritten), so ordinary `process.env.MY_API_KEY` reads behave the same on Workers as under `frontmcp dev`. Non-string bindings (KV, D1, R2, Durable Objects) stay on `env`, which the entry forwards to the handler along with `ctx`. Inside a tool, resource, prompt, agent or job, read them with `this.workerEnv` (e.g. `this.workerEnv?.MY_KV as KVNamespace | undefined`) — it is the request's Worker `env` (string bindings included), read-only, and `undefined` where the request carries no `env` (Node/Express, stdio); a job run by `execute_job` reads the `env` of the request that ran it. The jobs of a workflow that a trigger starts (`event`, `webhook`, `schedule`) belong to no request and find none; the rules of an `event` workflow have that of the request that emitted the event. Work that every caller shares, such as a computed resource's `produce`, a `global` credential's `factory` or the providers of a lazy app, runs in no caller's request, and reads the `env` of the request that started it as `new FrontMcpContextStorage().getStore()?.platformEnv`. The providers of the server itself are built before a request context exists and find no `env` there: they read `process.env`. Neither does anything else a server loads while it starts, such as a skill's `loadInstructions()`; a skill whose load fails there is loaded again when a caller first needs it, with the `env` of that request. A direct server embedded in a Durable Object, queue consumer or custom route passes the bindings itself: `create({ workerEnv: env })` (server-wide default), `server.callTool(name, args, { workerEnv: env })` (one call; replaces the default, not merged) or `server.connect({ workerEnv: env })` (one client; `connect(config, { workerEnv: env })` without a server of your own) — kept per request, never copied into `process.env`. A direct call that is given none has none, also when a tool or shared work that has bindings makes it (up to 1.9.2 a direct server's `workerEnv` was always `undefined`). The `process.env` copy is the generated entry's doing: the SDK never writes `process.env`, so a hand-written entry around `createWebFetchHandler` / `getServerlessHandlerAsync()` does not get it. `NODE_ENV = "production"` set in `wrangler.toml` `[vars]` is read live by the runtime context, so production mode takes effect even though the value reaches `process.env` only on the first request. Wrangler inlines the literal `process.env.NODE_ENV` at build time (`"development"` under `wrangler dev`, `"production"` under `wrangler deploy`, unless the shell sets `NODE_ENV`); FrontMCP reads the `[vars]` value past that, so `this.runtimeContext.env` / `this.isEnv('production')` follow `[vars]` under `wrangler dev` too. A `process.env.NODE_ENV` in your own tool code is still wrangler's constant — read `this.runtimeContext.env`, or run `NODE_ENV=production npx wrangler dev`. FrontMCP follows that constant for one thing: with `development` the Worker is a local server, which answers `localhost`, `127.0.0.1` and `[::1]` only, whatever `[vars]` holds, and the client's address is `127.0.0.1` (see "The fetch handler as a local server" in `configure-http`). To reach it under another name, such as through a tunnel or that of `routes` in `wrangler.toml`, which `wrangler dev` hands to the Worker, set `allowedHosts`. Run `wrangler deploy` with `NODE_ENV` unset or `production`: a value the shell sets is the constant of the deployed Worker too.

A value read at module-eval time — inside the `@FrontMcp({...})` argument itself — is still `undefined`, because the copy happens on the first request. Read configuration inside `execute()` / `read()`, or rely on `nodejs_compat_populate_process_env` (emitted by default), which populates `process.env` before your module evaluates.

To keep bindings out of `process.env` entirely, add `nodejs_compat_do_not_populate_process_env` to `wrangler.compatibilityFlags`. Cloudflare's flag only suppresses population at module evaluation, so the build also drops the first-request bridge from the generated entry — otherwise it would put back exactly the values you excluded. Every binding is then read from the `env` argument only.

### Required secrets

`NODE_ENV = "production"` in `[vars]` makes this a production deployment, where FrontMCP refuses its development fallbacks:

| Secret               | Required when                                                                                                                                                                                                                                         | Failure without it                                                                                                                                                                                                                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_SESSION_SECRET` | in production, with `sessions`, for clients on a protocol version before 2026-07-28: their session ids are encrypted with it (2026-07-28 requests need none). Also without `sessions`: with `notifications` in production, and with `runs` everywhere | their `initialize` answers `500 {"error":"server_misconfigured","code":"SESSION_SECRET_REQUIRED"}`; with `transport.defaultProtocolVersion: 'legacy'`, `notifications` or `runs` every request does (the server refuses to start). A `createEdgeMcp()` Worker starts with `'legacy'` too, and refuses only the older clients |
| `JWT_SECRET`         | `auth.mode` is `local` or `remote` (these mint tokens)                                                                                                                                                                                                | the server refuses to start; requests answer `500 {"error":"server_misconfigured","code":"JWT_SECRET_REQUIRED"}`                                                                                                                                                                                                             |

```bash
npx wrangler secret put MCP_SESSION_SECRET   # openssl rand -hex 32

# Only when auth.mode is `local` or `remote`; `public` and `transparent`
# never mint local JWTs and do not read this.
npx wrangler secret put JWT_SECRET           # openssl rand -hex 32
```

**When the server fails to start.** The Worker builds the server on its first request. A failed build is answered, never thrown to the platform, and the error's message is not echoed:

- A configuration fault (missing or weak secret, a startup check, a config the schema refuses): `500 {"error":"server_misconfigured","code":"…"}` — codes `AUTH_MODE_REQUIRED`, `BACKGROUND_RUNS_UNAVAILABLE`, `NOTIFICATION_HUB_UNAVAILABLE`, `CLOCK_STORE_INVALID`, `SESSION_SECRET_REQUIRED`, `JWT_SECRET_REQUIRED`, `JWT_SECRET_INVALID`, `VAULT_SECRET_REQUIRED`, `SIGNING_KEY_INVALID`, `TRANSPARENT_AUDIENCE_REQUIRED`, `AUTH_CONFIGURATION_ERROR`, `UNENFORCED_METADATA`, `IN_MEMORY_STATE`, `ENTRY_SCHEMA_INVALID`, `TOOL_ALIAS_CONFLICT`, `TOOL_NAME_COLLISION`, `TOOL_UI_CONFIGURATION`, `DUPLICATE_PLUGIN`, `DUPLICATE_PLUGIN_ENTRY`, `PLUGIN_CONFIGURED_TWICE`, `CONFIG_INVALID`.
- Anything else (a remote that refused the connection, a package that failed to load): `503 {"error":"server_unavailable","code":"SERVER_START_FAILED"}` with `Retry-After`.

The failure is kept until a retry delay passes (1 s, doubling up to 60 s); the first request after it builds again. The cause is logged once per attempt (`wrangler tail`). Same for `createEdgeMcp()`, `createFetchHandler()` on an edge isolate, and each session Durable Object.

Because `[vars]` reach `process.env`, `npx wrangler dev` sees the same `NODE_ENV=production` the deployment does, so a missing secret fails locally rather than only after a successful deploy. With `routes` in the configuration, run `npx wrangler dev --infer-origin-from-routes false`: by default wrangler replaces the host of local requests with the route's, and a local server answers `403` to any but its loopback names.

### Background tasks and jobs

A Worker ends with its answer, so each background task, job and workflow run gets a Durable Object of its own. Turn that on with `runs`, and give tasks and jobs a store that every isolate reads:

```ts
// frontmcp.config.ts
deployments: [{ target: 'cloudflare', runs: {}, storage: { d1: { databaseId: '…' } } }];

// main.ts
@FrontMcp({
  // …
  // or 'cloudflare-durable-object' with storage.durableObject; set the one you use, or both
  tasks: { storage: { type: 'cloudflare-d1' } },
  jobs: { enabled: true, store: { type: 'cloudflare-d1' } },
})
```

```bash
npx wrangler secret put MCP_SESSION_SECRET   # openssl rand -hex 32; in .dev.vars for `wrangler dev`
```

The build exports the class (`FrontMcpRun`) and writes its binding (`FRONTMCP_RUNS`) and migration into `wrangler.toml`. With `createEdgeMcp()`, set `runs: {}`, export `mcp.RunDurableObject` as `FrontMcpRun` and write both yourself.

- **What a run is:** the Worker checks and counts the call, stores the record of the run, hands it over and answers. The object's alarm then runs the tool, job or workflow as the same caller. Authorization, authorities, credentials, concurrency limits, approvals and job permissions are checked again at that start.
- **The caller's data:** the object keeps the session, the auth info with the access token, the client's name and IP address, and of the headers `User-Agent`, `Accept`, `Content-Type`, `x-frontmcp-*` and those `http.forwardHeaders` names. All of it is sealed with `MCP_SESSION_SECRET`, and deleted before the run starts. Cookies, the `Authorization` header, a DPoP proof and every other header stay behind. A caller over 256 KB is refused with `BACKGROUND_RUN_TOO_LARGE`.
- **Time:** a run may take 14 minutes, with its retries, its steps and its waits for a slot; then its `this.signal` aborts. A task is then `failed`, and a job or workflow run `interrupted`. No retry starts past that time. A run that has not started within 5 minutes, or before its access token expires, is `failed`.
- **CPU time:** Cloudflare allows a run 30 seconds of CPU time. `runs: { cpuMs: 300000 }` writes the most it allows, 5 minutes, into `wrangler.toml` as `limits.cpu_ms`; it then holds for every request of the Worker. Waiting for a `fetch` uses none.
- **A run the platform ends** (a new version of the Worker, a crash, a limit) leaves a task `failed`, and a job or workflow run `interrupted`. It is never run again on its own: check what it did, then start it again. A job's `cleanup` then runs in another place than the job did, such as the request that reads the run, so it can't use what the job kept in memory. It must stand a second run.
- **Input:** a task that asks a client on protocol 2026-07-28 for input holds no object while it waits. An older client can't be asked from a background run: when its tool asks, the task is `failed` with `ELICITATION_NOT_SUPPORTED`.
- **How many:** one caller may have 16 unfinished tasks (`tasks.maxConcurrentPerSession`) and 16 unfinished job and workflow runs (`jobs.background.maxRunsPerCaller`; past it `JOB_BACKGROUND_LIMIT`). For jobs, callers without an identity share one count, and each webhook and event has its own: raise the number if you serve many of them.
- **Reading it:** `tasks/get`, `tasks/result`, `tasks/list` and `tasks/cancel`, and `get_job_status`, `cancel_job` and `job://runs/{runId}`, work on every isolate, for the owner alone.
- **Telling the client:** a task runs in another place than its session, so its status, progress and log lines reach the client only with [`notifications`](#what-clients-hear-of-other-places-notifications). Otherwise let the client poll. The progress of a job or workflow run is always read, with `get_job_status`.
- **Cost:** a short run takes one request to its object (two with a cancel) and the time the object is active, and in D1 about 7 reads and 11 writes for a task, and 8 reads and 14 writes for a job. A running job adds two reads each second, for a cancel. The object builds the server again, so a start takes as long as that of an isolate.
- **Plan:** use Cloudflare's paid plan. The free plan allows a request 10 ms of CPU time.

Without `runs`, a tool with `execution: { taskSupport: 'optional' }` runs in the call, `'required'` tools can't be called, and `tasks: { enabled: true }` fails the build and the start (`BACKGROUND_RUNS_UNAVAILABLE`). Jobs run with `background: false`; with `true`, and from a webhook or an event, they are refused with `JOB_RUNNER_UNAVAILABLE`. `cloudflare-kv` can't keep tasks or runs: it has no compare-and-set.

**Work longer than 14 minutes:** send it to a [Cloudflare Queue](https://developers.cloudflare.com/queues/) or a [Workflow](https://developers.cloudflare.com/workflows/), store the result, and give the model a second tool that reads it by its id.

The example for a queue needs signed-in callers. Without a sign-in, a caller can have another `sub` in each request, and then doesn't find its own export.

```ts
// wrangler.toml: a [[queues.producers]] with queue = "exports" and binding = "EXPORTS". The consumer Worker writes
// the result into the D1 table exports (id, owner, result).
@Tool({ name: 'start_export', description: 'Start an export. Read it with get_export.', inputSchema: {} })
class StartExport extends ToolContext {
  async execute() {
    const queue = this.workerEnv?.EXPORTS as Queue;
    const id = randomUUID(); // from @frontmcp/utils
    await queue.send({ id, owner: this.auth.user.sub });
    return { id, status: 'queued' };
  }
}

@Tool({ name: 'get_export', description: 'Read an export by its id', inputSchema: { id: z.string() } })
class GetExport extends ToolContext {
  async execute({ id }: { id: string }) {
    const database = this.workerEnv?.FRONTMCP_DB as D1Database;
    const row = await database
      .prepare('SELECT result FROM exports WHERE id = ? AND owner = ?')
      .bind(id, this.auth.user.sub)
      .first<{ result: string }>();
    return row ? { status: 'done', result: row.result } : { status: 'working' };
  }
}
```

### Startup checks

`createFetchHandler()` and `createEdgeMcp()` (and so every Worker) serve every scope at its own path, as the Node server does: each `splitByApp` app and each `standalone` app at `<entryPath>/<appId>`, the server's apps at the entry path. With `splitByApp`, the entry path answers `404` with the list of endpoints. An app without an `auth` of its own has the server's; before you deploy, check which apps are `standalone`, as each is reachable at its path. They also serve `http.routes` and channel webhook routes, behind the same `throttle.ipFilter` and `session:verify` checks as the Express host (route paths take literal and `:param` segments); up to 1.9.4 they answered 404.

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

The worker's transport is driven by the standard `http` + `transport` config (the same fields the Express host reads), so behaviour is identical on both adapters. The worker serves the server's own MCP endpoint at **exactly one path** — `http.entryPath` (the worker root `/` when unset) — not a guessed `/` + `/mcp` set. A `standalone` app, and each app of a `splitByApp` server, has its own endpoint at `<entryPath>/<appId>`. Cloudflare never strips the path before it reaches the worker:

| Clients use                           | `http.entryPath` | `wrangler.toml` route                                                    | Worker serves |
| ------------------------------------- | ---------------- | ------------------------------------------------------------------------ | ------------- |
| `https://mcp.example.com` (subdomain) | omit (`/`)       | `routes = [{ pattern = "mcp.example.com", custom_domain = true }]`       | `/`           |
| `https://example.com/mcp` (path)      | `'/mcp'`         | `routes = [{ pattern = "example.com/mcp*", zone_name = "example.com" }]` | `/mcp`        |

```ts
createEdgeMcp({
  /* …info, apps… */
  http: {
    entryPath: '/mcp', // the server's own endpoint (omit → root '/')
    cors: { origin: true }, // browser MCP clients (e.g. Inspector "Direct" mode); { origin, credentials, maxAge }
  },
  // transport: 'legacy'/'modern' → SSE streaming on POST; 'stateless-api' → buffered JSON.
});
```

- **CORS** ← `http.cors` (`false` disables). A function `origin` is called for each request, as on the Node server: `(origin, callback) => callback(null, allowed)`. An origin it refuses, or for which it throws, rejects or passes an error, gets no CORS headers, and the request is served without them.
- **SSE** ← derived from the transport protocol (streaming under `legacy`/`modern`, buffered JSON under `stateless-api`). The server→client `GET` stream is served only with stateful sessions (below); a stateless worker answers `GET` with `405`.
- A trailing slash is normalized (`/mcp/` matches `/mcp`). `/healthz` answers a liveness 200 whatever `entryPath` is. `/readyz` is off on a Worker and answers `404`, unless `health: { readyz: { enabled: true } }` turns it on.

## Workers Limitations

- **Worker size**: at most 64 MiB uncompressed, on the free and the paid plan. The compressed size has no limit. `npx wrangler deploy --dry-run --outdir bundled/` prints the size that counts as `Total Upload`. A Worker also has 1 second to start, and a larger one takes longer, so remove the packages it doesn't use.
- **CPU time**: 10 ms on the free plan. On the paid plan 30 seconds by default, and up to 5 minutes with `limits.cpu_ms` in `wrangler.toml` (300,000). Long-running operations must be optimized or use Durable Objects.
- **JSON Schemas**: a Worker can't run code made from text, as Ajv makes it, so entries with a JSON Schema or a TypeBox schema, and elicitation answers, are checked with `@cfworker/json-schema`, in a browser build too. Its messages differ, and it takes some values that Ajv on Node.js refuses:
  - `multipleOf` allows a difference of about 1e-7: with `multipleOf: 1`, `3.00000001` passes.
  - The formats `byte`, `int32`, `int64`, `iso-time` and `iso-date-time` are not checked. `time` passes without an offset, `email` without a dot in the domain, and `ipv4` with leading zeros.
  - `enum` and `const` take `{}` for `[]`, and an object with the keys `"0"`, `"1"`, … for the list with the same items.
  - With `$schema` set to draft-07, keywords beside a `$ref` are ignored, as that draft says. Put the `$ref` in an `allOf`.

  A call of an entry whose schema has a `$dynamicRef` fails there, as nothing would check what it stands for: write a `$ref`.
  The answers of a remote app's tool whose `outputSchema` has one are given on without a check, and a warning says so.

  A check there makes 300,000 reads of a value where a schema has a `$ref`, on Node.js 3,000,000, so it refuses some values that Node.js takes, with `the value is not checked`: those with several levels of a schema whose `anyOf` has branches that all take the value. Give each branch a required property with a `const` of its own, such as `kind`, and the check takes them there too.

  If one of these matters, check the value in your own code too, or use a Zod schema, which is the same everywhere.

- **No native modules**: `better-sqlite3` and other native Node.js modules are not available. Use KV, D1, or Upstash Redis for storage, or FrontMCP's SQLite stores in a Durable Object, which run on the object's own SQLite database without `better-sqlite3` (see `setup-sqlite`, "In a Cloudflare Durable Object").
- **Streaming**: Streamable HTTP works, including SSE responses (`POST` with `Accept: text/event-stream`) and, with stateful sessions, the server→client SSE `GET` stream. The worker uses the SDK's `WebStandardStreamableHTTPServerTransport` — which **is** the standard Streamable HTTP transport (the Node `StreamableHTTPServerTransport` is a thin `req`/`res` wrapper over it, so there's one engine). **Server→client notifications** on the standalone `GET` stream require **stateful sessions** — set `sessions: {}` and bind the `SessionDurableObject` (Durable Object) per `Mcp-Session-Id`. Without it the worker is stateless and answers `GET` with `405`, as the spec allows for a server that offers no `GET` stream. A stateless worker also returns no `Mcp-Session-Id` to a session-based (2025-06-18) client; each of its requests is served on its own.

### Traces, logs and metrics

With `observability` set, each request sends its traces to an OTLP collector when it ends, without its client waiting, and its log lines when `observability.logging.sinks` names an `otlp` sink. Set the collector with `OTEL_EXPORTER_OTLP_ENDPOINT`, and its key as a secret: `OTEL_EXPORTER_OTLP_HEADERS` for the traces, and a variable that the sink's `headers` read. Install `@frontmcp/observability` and `@opentelemetry/sdk-trace`: the build bundles them when the config names `observability`. `metrics: { enabled: true }` serves `/metrics`, with the numbers of the isolate that answers. The `frontmcp-observability` skill has the details (`tracing-setup`, `structured-logging`, `metrics-endpoint`), also for an entry of your own with `createEdgeMcp()`.

### Stateful sessions (Durable Object)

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
new_sqlite_classes = ["FrontMcpSession"]
# With `sessions`, a production Worker needs MCP_SESSION_SECRET for clients on a
# protocol version before 2026-07-28. Set it as a SECRET, not a var —
# `[vars]` is committed plaintext:
#   npx wrangler secret put MCP_SESSION_SECRET   # openssl rand -hex 32
```

An `initialize` that the Worker's own `http:request` flow admits (its limits, IP filter and sign-in) opens a session and its DO, under an id the server issues, encrypted with `MCP_SESSION_SECRET`. A request with that id goes to the DO. Every other request is answered by the Worker, with no DO: `404` for an id the server did not issue, `400` without one, and a 2026-07-28 request, which has no session, is served there. The server in a DO has the same `throttle`, production defaults included, and counts for its own session. Since 2.0; a session opened before the upgrade, or under another `MCP_SESSION_SECRET`, gets `404`, on which an MCP client opens a new one.

Sessions belong to one endpoint: the server's own, or the first app's when the server's own has no app (`splitByApp`, or every app `standalone`). The other endpoints are served without sessions, as on a Worker without `sessions`. So is the whole Worker when its `env` has no Durable Object under the name of the binding; a warning at startup names it.

One DO per session holds a persistent transport so the `GET` notification stream stays open and `tools/call` notifications reach it. It runs the **same `http:request` flow** (auth/session:verify/router/audit/metrics + hooks) as the stateless path — so transparent auth returns `401` + `WWW-Authenticate` on the worker too.

A session belongs to the caller that opened it: the `Mcp-Session-Id` only addresses the DO, so the flow's `checkPersistentSessionOwner` stage binds the session to the caller of its first request (verified issuer + subject, plus its tenant when `auth.tenant` is set, else its token) and answers anyone else with `404` and the JSON-RPC error `-32600` `Session not found` (`data.code: SESSION_NOT_FOUND`) on `POST`, `GET` and `DELETE`, before every protocol handler (2026-07-28 included). On a public server (anonymous callers, no token) the unguessable session id is the only credential. The owner ends its session with `DELETE`.

Cloudflare evicts an idle DO after a minute or two and restarts it on every deploy, and the session goes on. The DO keeps in its `state.storage` who owns the session, the protocol version, client info and capabilities of its `initialize`, its resource subscriptions, its log level and the skills its client activated, but no token, and restores them on the owner's next request. What to expect:

- **Streams end with the DO.** The client opens its `GET` stream again and gets its notifications there; one sent in between is lost. What a tool kept in memory, and a task that was running, are gone too.
- **`404` means open a new session.** A session that ended, expired or can't be restored answers every request with it. One opened on a version before 2.0.0-rc.4 does so once its DO restarted, but for an `initialize` of its owner, which opens it again.
- **Idle sessions are deleted.** The DO's alarm deletes a session without a request or an open stream for `transport.sessions.idleTimeoutMs` (30 minutes by default), at the latest after one and a half times that. `false` keeps it until its owner sends `DELETE`, which deletes it at once. While the DO's storage can't be deleted, the `DELETE` is answered `503` (`SESSION_STORAGE_UNAVAILABLE`) and can be sent again; until then the session may go on after a restart.
- **A session keeps up to 64,000 characters** (as JSON) of client info, capabilities and subscribed URIs. An `initialize` or `resources/subscribe` that goes past it is answered `400` (`SESSION_DATA_TOO_LARGE`). A DO with key-value storage takes values of up to 128 KiB.
- **`wrangler dev`** reads `MCP_SESSION_SECRET` from `.dev.vars` and keeps sessions over its own restart only with it. Without it, a Worker with `NODE_ENV = "production"` in `wrangler.toml` opens no session, and any other one seals the session ids with a value of the process.

A request is known by its session, as on Node: `this.context.verifiedSessionId` is its id, and session memory, session approvals, session-scoped credentials, `CONTEXT` providers and limits with `partitionBy: 'session'` belong to that one session. `throttle.global` is counted before the session is known, so there `'session'` counts per signed-in user. `DELETE` runs the providers' `onSessionEnd()`, which erases the session's memory in Remember; a session that expires runs it only if its DO is still in memory, so give what you keep per session a TTL (`retention` in Remember). **Since 2.0** (BC2-361).

**Limits.** The Worker verifies the caller of every session request and counts it in `throttle.global` before it reaches the session's DO, so a caller has one limit over all its sessions (since 2.0; by default 600 requests a minute in production). A request past it is answered `429` and starts no work in the DO. Each isolate of the Worker counts on its own, and each DO counts the requests of its session, a tool's limits and `globalConcurrency` on its own, unless `throttle.storage` names one store for them all: a Durable Object or D1. A `partitionBy` of `'session'` or a function is counted in the DO only. The hooks of the `http:request` flow run in the Worker and in the DO for each session request, except those of the stages after `checkPersistentSessionOwner`, such as `handleWebFetch`: these run in the DO only.

OAuth sign-in works on the worker too, including `/oauth/provider/:providerId/callback` (a federated provider's redirect and the federated consent submission): path parameters are matched like Express.

### What clients hear of other places (`notifications`)

A Worker runs in many isolates at once, and each session and each background run has a Durable Object of its own. A client's open stream hears of what happens in the isolate or object it is open in, and with `notifications` of the rest too:

```ts
deployments: [{ target: 'cloudflare', sessions: {}, runs: {}, notifications: {} }];
```

The build exports the class `FrontMcpHub` and writes its binding (`FRONTMCP_HUB`) and migration into `wrangler.toml`. With `createEdgeMcp()`, set `notifications: {}`, export `mcp.HubDurableObject` as `FrontMcpHub` and write both yourself. The secret `MCP_SESSION_SECRET` signs what is passed on: a production Worker does not start without it. For `wrangler dev` it goes into `.dev.vars`. `notifications` is off by default, also in a project from `frontmcp create --target cloudflare`. Without it, a Worker with `sessions` says once at its start what is not passed on.

| What happens                                                                    | Who hears of it                                                                                            |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `this.notifyResourceUpdated(uri)`                                               | The sessions that subscribed to the URI, and the `subscriptions/listen` streams that name it               |
| `this.notifyResourceListChanged()`                                              | Every session with an open stream, and the `subscriptions/listen` streams that ask for it                  |
| `this.events.publish()`                                                         | The `events/stream` streams of that event                                                                  |
| The status, `this.progress()` and `this.notify()` of a background task (`runs`) | The session that started it. A client on protocol 2026-07-28 has no session, and reads it with `tasks/get` |

- **Who may know** is checked where the stream is open, for its own caller and at that moment: an update is told to those who may still read the resource, and a client whose access token has expired is told nothing. For a resource, what is passed on names the URI, not the content. An event goes over the hub with its payload and its `audience`, and each stream applies the `audience`, `authorize()` and `match()` for its own reader, as on Node.js.
- **The messages of a task** go out at once, and then all that wait together, once a second at most, with the last progress of each token. The last ones go out as the task ends. One of more than 64 KB is not passed on, and past 100 that wait the oldest log lines give way. A run waits up to 5 seconds at its end for its last messages to arrive, and is not made to fail by them.
- **Nothing is kept.** What happens while a client has no stream open is not told later, and neither is what happens while a stream is cut off from the hub. Such a stream stays open and connects again, after a second at first and then up to a minute apart. A client reads again what matters to it when it opens its stream.
- **What stays in one isolate:** changes of the lists of tools and prompts, channel messages, log messages to all clients, and live resources, whose values a `resourceStore()` keeps in memory on a Worker. Keep such a value in D1 or a Durable Object, and call `this.notifyResourceUpdated(uri)` when it changes.
- **`events/stream`** needs `notifications`: without it, a Worker from `frontmcp build` does not offer it, and with `createEdgeMcp()` a stream carries only what its own isolate publishes. `events.subscriptions.maxPerPrincipal` counts the streams of a caller over all isolates. Callers that nobody signed in are counted by their address. A stream ends with its isolate. No isolate keeps events for a closed stream, so a client that comes back with its cursor reads `truncated: true`, and so does an open stream that was cut off from the hub for a while. `events/poll` still reads what its own isolate published, so use a stream or webhooks for events that the server publishes, and `events/poll` for events with `check()`.
- **Limits:** the hub takes 500 session streams and 500 `subscriptions/listen` streams of one caller, and 32,768 in all. One more `subscriptions/listen` is refused. One more session stream opens, but hears only of its own session until another one ends, and the server logs a warning.
- **Cost:** each change takes one request to the hub, whether anybody follows it or not, and so does each stream as it opens or connects again. Changes that a call announces in one go, without an `await` between them, take one request together. A job run changes its resource `job://runs/{id}` with each `this.progress()`, so each takes one. An open stream takes none while nothing changes, and an idle `events/stream` or `subscriptions/listen` stream costs no duration of a Durable Object, as it is open in the Worker and the hub sleeps. What the hub sends is free. The messages of a task take one request to the session's object each time, so a task that always has something to say takes up to 60 a minute and one more for its end.
- **To switch it off,** take `notifications` out of the config. After a build, also take `FRONTMCP_HUB` and `FrontMcpHub` out of `wrangler.toml`. After a deploy, leave the old `[[migrations]]` as they are and add one with a new tag and `deleted_classes = ["FrontMcpHub"]`, else the next deploy fails. The hub keeps no data.

## Cloudflare stores (KV, D1, Durable Objects)

FrontMCP's stores take a `@frontmcp/utils` store config, and three run on the Worker's own storage. Each reads its binding from the Worker's `env`, which `@frontmcp/edge` records on every request.

| Store          | `type`                      | Default binding  | Consistency                                                       | Counters, compare-and-set | TTL                |
| -------------- | --------------------------- | ---------------- | ----------------------------------------------------------------- | ------------------------- | ------------------ |
| Durable Object | `cloudflare-durable-object` | `FRONTMCP_STORE` | Strong (one instance runs every call)                             | Atomic                    | Any                |
| D1             | `cloudflare-d1`             | `FRONTMCP_DB`    | Strong (every statement on the primary)                           | Atomic                    | Any                |
| KV             | `cloudflare-kv`             | `FRONTMCP_KV`    | Eventual (a write can take 60 s or more to reach other locations) | None (they throw)         | 60 seconds or more |

| What is kept                    | Option                                                         | Use                                   |
| ------------------------------- | -------------------------------------------------------------- | ------------------------------------- |
| Sessions                        | `deployments[].sessions`                                       | The session Durable Object            |
| Sign-ins, codes, refresh tokens | `deployments[].authStore`, or `auth.tokenStorage: { adapter }` | Durable Object or D1, never KV        |
| Accepted signed requests        | `jobs.store`, `events.store` or `idempotency.store`            | D1 or Durable Object, never KV        |
| Used DPoP proofs (`auth.dpop`)  | The store of sign-ins, else as for signed requests             | D1 or Durable Object, never KV        |
| Rate limits and concurrency     | `throttle.storage`                                             | Durable Object (best) or D1, never KV |
| Job runs                        | `jobs.store`                                                   | D1 or Durable Object, never KV        |
| Results of `idempotent` tools   | `idempotency.store`                                            | D1 or Durable Object, never KV        |
| Event subscriptions, deliveries | `events.store`                                                 | D1 or Durable Object, never KV        |
| Persistent questions, sign-ins  | `elicitation.persistent.storage`                               | D1 or Durable Object, never KV        |
| Background tasks                | `tasks.storage`                                                | D1 or Durable Object, with `runs`     |
| `authProviders` credentials     | `authProvidersVault.storage: { adapter }`                      | D1 or Durable Object                  |
| Remember                        | `RememberPlugin.init({ type: 'storage', storage })`            | D1, or KV when a stale read is fine   |
| Cached tool results             | `CachePlugin.init({ type: 'storage', storage })`               | KV (best), D1 or Durable Object       |

```ts
import { CloudflareDurableObjectStorageAdapter } from '@frontmcp/edge';
import CachePlugin from '@frontmcp/plugin-cache';
import RememberPlugin from '@frontmcp/plugin-remember';

@FrontMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [MyApp],
  auth: { mode: 'local', tokenStorage: { adapter: new CloudflareDurableObjectStorageAdapter() } },
  throttle: { enabled: true, storage: { type: 'cloudflare-durable-object' } },
  jobs: { enabled: true, store: { type: 'cloudflare-d1' } },
  idempotency: { store: { type: 'cloudflare-d1' } },
  plugins: [
    RememberPlugin.init({ type: 'storage', storage: { type: 'cloudflare-d1' } }),
    CachePlugin.init({ type: 'storage', storage: { type: 'cloudflare-kv' } }),
  ],
})
class MyServer {}
```

```ts
// frontmcp.config.ts — the build writes [[kv_namespaces]], [[d1_databases]], the Durable Object binding and its
// migration into wrangler.toml, and exports the Durable Object class (FrontMcpStore) from the entry. Needs @frontmcp/edge.
export default {
  name: 'my-worker',
  deployments: [
    {
      target: 'cloudflare',
      storage: {
        kv: { id: 'your-kv-namespace-id' }, // leave id out to let wrangler create the namespace on deploy
        d1: { databaseName: 'frontmcp', databaseId: 'your-d1-database-id' },
        durableObject: {},
      },
    },
  ],
};
```

The D1 adapter creates its table (`frontmcp_kv`) on first use. One Durable Object instance serves every call of a store (about 1,000 requests a second at most): give heavy stores their own instance with `cloudflareDurableObject: { name }`, or use D1.

A server whose `jobs.store`, `idempotency.store`, `events.store` or `elicitation.persistent.storage` names D1 or a Durable Object does not start without the binding, and the log names it. Except for `events.store`, it does not start either while the database or the object can't be reached: an isolate that starts then refuses every request until the store is back. `frontmcp build` needs no binding. A job on a Worker lives as long as the request that runs it: see [`create-job`](../../frontmcp-development/references/create-job.md).

Only `local` and `remote` auth keep sign-ins, so only they have a store of sign-ins: `deployments[].authStore` and `auth.tokenStorage` do nothing with any other `auth.mode`. A public Worker with [webhook workflows](../../frontmcp-development/references/create-workflow.md), [webhook channels](../../frontmcp-channels/references/channel-sources.md) with `auth: { type: 'hmac' }` or a signed [events publish endpoint](../../frontmcp-development/references/create-event.md) keeps the accepted requests in the D1 database or Durable Object of `jobs.store`, `events.store` or `idempotency.store`, the first that names one; an Upstash `redis` comes before all of them. So does a Worker with `auth.dpop` in `transparent` mode, for the DPoP proofs it accepted. Without such a store each isolate remembers them on its own, one request or proof can count several times, and the Worker logs a warning when it starts. A Worker that needs a store for this alone sets `idempotency: { store: { type: 'cloudflare-d1' } }`, which needs no idempotent tool.

Each accepted proof or signed request is one `INSERT` into D1 or one call of the Durable Object, before the request is served, and its row is deleted after it has expired. With `auth.dpop`, that is one more write for each request. D1 counts the row and its index entry as two rows written, and deleting them counts too; the Free plan has 100,000 rows written a day ([D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), read on 2026-12-28). A Durable Object is also billed for the rows it reads: once a minute, when entries have expired, it reads all it keeps to delete them ([its pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), read on 2026-12-29). While the store does not answer, for 5 seconds at most, or fails, such a request gets `503` and has no effect.

## Work that no request starts (`clock`)

Nothing runs in a Worker between requests. With `clock`, a Cron Trigger calls the Worker, every minute by default, and each call does what is due:

- the server's [duties](../../frontmcp-development/references/create-duty.md)
- the runs of [scheduled workflows](../../frontmcp-development/references/create-workflow.md#on-a-cloudflare-worker), each in a Durable Object of its own, so they need `runs` too
- webhook deliveries of [events](../../frontmcp-development/references/create-event.md) that are due again, and the end of expired event subscriptions
- the end of [job runs](../../frontmcp-development/references/create-job.md) whose isolate stopped, with their `cleanup`

Without `clock`, duties and scheduled workflows do not run, and the rest waits for a request that comes across it.

```typescript
// frontmcp.config.ts
export default {
  name: 'my-worker',
  deployments: [
    {
      target: 'cloudflare',
      storage: { d1: { databaseId: 'your-d1-database-id' } },
      clock: { store: { type: 'cloudflare-d1' } }, // or 'cloudflare-durable-object', with storage.durableObject
    },
  ],
};
```

`frontmcp build` writes the trigger into `wrangler.toml` and exports `scheduled()` from the entry:

```toml
[triggers]
crons = ["* * * * *"]
```

A `wrangler.toml` that has triggers already is left as it is: the build stops and names the expression to add. `clock.cron` sets another one, such as `'*/5 * * * *'` for fewer calls. With `createEdgeMcp()`, pass the same `clock` and write the trigger yourself. Next to `managed`, give the bundle's refresh a trigger with an expression of its own: the clock answers only the one in `clock.cron`. An environment with triggers of its own (`[env.<name>.triggers]`) does not get those of the Worker, so add the expression there too; the build warns of one without it.

- **The store** keeps which work was taken, so two calls at once, or one too many, do nothing twice. What is due is read from the store and the server's time, not from the call. Without its binding the server does not start, and the error names it.
- **Precision:** one minute. A duty's `every` counts in whole minutes there: 10 seconds run every minute, and 90 seconds every 2 minutes. A cron runs at the first call after its time. Times that passed without a call, such as during a deploy, are made up for by one run. Cloudflare needs up to 15 minutes to put a new or changed trigger into effect.
- **A duty may run 14 minutes.** Then its `signal` aborts, and 30 seconds later the clock waits for it no longer. Cloudflare ends the call after 15 minutes.
- **How much one call does:** it reads events with `check()` for their webhook subscriptions, no read started after 15 seconds. Then it makes at most 300 webhook deliveries, none of them started after 45 seconds, and it ends at most 100 expired subscriptions. What is left goes with the next call. So a call stays well below the 10,000 D1 queries that the paid plan allows it by default, and leaves room for your duties.
- **All isolates count as one place:** `scope: 'machine'`, `'workspace'` and `'cluster'` are the same there, and `prefer` is not asked.
- **Failures:** work that fails is logged and holds no other up. The call then counts as failed in the Worker's Cron Events. So does a duty that still runs 30 seconds after its `signal` aborted, a scheduled workflow that could not start, and work whose store did not answer.
- **`/readyz`** shows the time of the last call as `probes.clock.details.lastTickAt`: `null` means that no trigger has called yet.
- **A `@Worker()` provider does not run**, with or without a clock: it needs a process that stays up.

**Use Cloudflare's paid plan.** The free plan gives a call 10 ms of CPU, so Cloudflare may end it before its work is done, and 5 triggers for each account. Cloudflare's figures on 29 December 2026 for the paid plan: a call every minute is 43,200 of the 10 million requests a month that are included, and its CPU time counts towards the 30 million ms included (30 seconds a call, or up to 5 minutes with `limits.cpu_ms`). Waiting is not billed. The calls to the store come on top: rows read and written on D1, or one request each to a Durable Object, of which 1 million a month are included. When nothing is due, a call of the trigger makes 1 call to the store, 5 more for each duty, 4 more for each scheduled workflow, and 3 more for a server with events and jobs. An event with `check()` takes 7 more, and 4 for each of its webhook subscriptions. With one duty, events and jobs that is 9 a minute, or about 390,000 a month.

## Troubleshooting

| Problem                                                             | Cause                                             | Solution                                                                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker exceeds size limit                                           | Too many bundled dependencies                     | Review dependencies and remove unused packages to reduce bundle size                                                                           |
| Module format errors                                                | Worker bundled as a Service Worker                | FrontMCP Cloudflare builds emit an **ES Module Worker** (`export default { fetch }`); `nodejs_compat` requires it. Don't force `type`/CommonJS |
| KV binding errors                                                   | Namespace not created or binding name mismatch    | Run `npx wrangler kv namespace create` and copy the `id` into `wrangler.toml`                                                                  |
| `the Worker has no binding "FRONTMCP_DB"`                           | A store's binding is missing from `wrangler.toml` | List the store in `deployments[].storage` and rebuild, or add the binding by hand                                                              |
| A duty never runs, and `lastTickAt` in `/readyz` is `null`          | No Cron Trigger calls the Worker                  | Add the expression of `clock.cron` to `[triggers] crons`, deploy, and allow 15 minutes                                                         |
| `not available in browser`                                          | Custom bundle without `workerd`                   | Add `workerd` to the bundler's conditions (wrangler adds it)                                                                                   |
| `is not in this bundle` or `no such file in this bundle` in the log | The build left out a widget, page or skill file   | Read the `not bundled` lines of the build output, which name the file and the reason                                                           |
| Timeout errors                                                      | CPU time exceeds plan limit                       | Upgrade plan or offload heavy computation to Durable Objects                                                                                   |
| CORS failures on MCP endpoint                                       | Missing CORS headers in Worker response           | Set `http: { cors: { origin: ['https://app.example.com'] } }` in `@FrontMcp({...})` or `createEdgeMcp({...})`                                  |

## Common Patterns

| Pattern            | Correct                                                                            | Incorrect                                                | Why                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module format      | ES Module Worker (`main = "dist/cloudflare/index.js"`, `export default { fetch }`) | Service Worker / forced CommonJS                         | FrontMCP Cloudflare builds emit an ES Module Worker at this exact path, and each build writes it to `main`. `nodejs_compat` requires the Module shape |
| Transport key      | `transport: { protocol: 'modern' }` (or `{ sse: true, streamable: true }`)         | `transport: { type: 'sse' }`                             | The schema field is `protocol`; valid presets are `'legacy' \| 'modern' \| 'stateless-api' \| 'full'`, or pass a `ProtocolConfig` object              |
| Storage binding    | `[[kv_namespaces]]` with matching `binding`                                        | Hardcoded KV namespace ID in code                        | Bindings are injected at runtime by Workers                                                                                                           |
| Compatibility date | Changed in `wrangler.toml` once the file exists                                    | Changing only `deployments[].wrangler.compatibilityDate` | The build writes the date only when `wrangler.toml` declares none, and keeps the one it finds                                                         |
| Build command      | `frontmcp build --target cloudflare`                                               | `frontmcp build` (no target)                             | Without `--target` the build makes the targets in `deployments` of `frontmcp.config`, or Node.js when it lists none                                   |
| Secrets            | `wrangler secret put MY_SECRET`                                                    | Storing secrets in `[vars]`                              | `[vars]` are visible in plaintext in the dashboard                                                                                                    |

## Verification Checklist

**Build**

- [ ] `frontmcp build --target cloudflare` completes without errors
- [ ] The build output lists every widget and skill file the server needs, and has no `not bundled` line
- [ ] `Total Upload` of `npx wrangler deploy --dry-run --outdir bundled/` is below 64 MiB

**Configuration**

- [ ] `wrangler.toml` has correct `name`, `main`, `compatibility_date`, and `nodejs_compat` in `compatibility_flags`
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

| Example                                                                                | Level        | Description                                                                                                                   |
| -------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| [`basic-worker-deploy`](../examples/deploy-to-cloudflare/basic-worker-deploy.md)       | Basic        | Deploy a FrontMCP server to Cloudflare Workers with a minimal configuration.                                                  |
| [`worker-custom-domain`](../examples/deploy-to-cloudflare/worker-custom-domain.md)     | Advanced     | Scaffold a FrontMCP project targeting Cloudflare, configure a custom domain, and verify the deployment.                       |
| [`worker-with-kv-storage`](../examples/deploy-to-cloudflare/worker-with-kv-storage.md) | Intermediate | Deploy a FrontMCP server to Cloudflare Workers that caches in KV, remembers in D1 and counts rate limits in a Durable Object. |

> See all examples in [`examples/deploy-to-cloudflare/`](../examples/deploy-to-cloudflare/)

## Reference

- **Docs:** <https://frontmcp.dev/reference/deployment#where-it-runs>
- **Related skills:** `build-for-cli`, `build-for-browser`, `build-for-sdk`
