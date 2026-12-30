---
name: deploy-to-vercel
description: Deploy a FrontMCP server to Vercel serverless functions with Upstash storage
---

# Deploy a FrontMCP Server to Vercel

This skill guides you through deploying a FrontMCP server to Vercel serverless functions with Upstash for persistent storage.

The FrontMCP CLI's Vercel adapter uses Vercel's [Build Output API v3](https://vercel.com/docs/build-output-api/v3): it produces `.vercel/output/functions/index.func/handler.cjs` plus `.vercel/output/config.json`. You do **not** author `api/frontmcp.ts` files, and you do **not** hand-write `rewrites` to `/api/frontmcp` — the build emits the full Build Output structure for you.

## When to Use This Skill

### Must Use

- Deploying a FrontMCP server to Vercel serverless functions
- Configuring Upstash as the persistence layer for sessions and skill cache
- Setting up a serverless MCP endpoint with automatic TLS and global CDN

### Recommended

- You already use Vercel for your frontend and want a unified deployment pipeline
- You need zero-ops scaling without managing Docker containers or servers
- Deploying preview environments per pull request for MCP server testing

### Skip When

- You need persistent connections, WebSockets, or long-running processes -- use `deploy-to-node` instead
- Deploying to AWS infrastructure or need AWS-specific services -- use `deploy-to-lambda` instead
- Your MCP operations routinely exceed the Vercel function timeout for your plan

> **Decision:** Choose this skill when you want serverless deployment on Vercel with minimal infrastructure management; choose a different target when you need persistent processes or AWS-native services.

## Prerequisites

- A Vercel account (https://vercel.com)
- Vercel CLI installed: `npm install -g vercel`
- A FrontMCP project ready to build

## Step 1: Build for Vercel

```bash
frontmcp build --target vercel
```

This produces a Vercel Build Output API v3 structure:

```text
.vercel/output/
├── config.json                            # routes /(.*) -> /index function
└── functions/
    └── index.func/
        ├── .vc-config.json                # nodejs24.x runtime + handler.cjs
        ├── handler.cjs                    # bundled handler (rspack CJS)
        ├── package.json                   # peer-dep manifest (@upstash/redis, etc.)
        └── node_modules/                  # peer deps that can't be statically bundled

vercel.json                                # version, buildCommand, installCommand
```

The adapter detects your package manager from the lockfile and writes the matching `installCommand` and a `buildCommand` that builds the **vercel target** through it: `npx frontmcp build --target vercel` (npm), `yarn frontmcp build --target vercel`, `pnpm exec frontmcp build --target vercel`, or `bunx frontmcp build --target vercel`. An existing `vercel.json` is left as it is — including one from `frontmcp create --target vercel`, which writes the same commands. Never set `buildCommand` to `<pm> run build`: the `build` script is `frontmcp build`, which builds the config's deployments (typically `node`) and never writes `.vercel/output`. No `api/` directory is involved.

## Step 2: Configure the Server for Upstash

Use the `upstash` provider so FrontMCP stores sessions, skill cache, and plugin state in Upstash Redis, over its REST API through `@upstash/redis` (install it in the project). FrontMCP 2.0 has no Vercel KV storage (BC2-052); Vercel moved its KV stores to Upstash:

```typescript
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ name: 'MyApp' })
class MyApp {}

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: { provider: 'upstash' },
  skillsConfig: {
    enabled: true,
    cache: {
      enabled: true,
      redis: { provider: 'upstash' },
      ttlMs: 60000,
    },
  },
})
class MyServer {}

export default MyServer;
```

Create an Upstash Redis database from the Vercel Marketplace (**Storage > Upstash for Redis**) or in the Upstash console, and connect it to the project. A store Vercel moved from KV keeps its `KV_REST_API_URL` and `KV_REST_API_TOKEN`: pass them as `url` and `token`, or set the same values as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.

> **Tasks and elicitation on Upstash:** the `redis` option's Upstash store runs without pub/sub, so background tasks and elicitation do not use it. The server still starts — tasks are skipped with a `[tasks]` startup warning unless `tasks: { enabled: true }` is set (which keeps `TaskStoreNotSupportedError`), and elicitation throws `ElicitationNotSupportedError` only when its store actually resolves to Upstash. Give tasks their own backend with `tasks: { redis }` or `tasks: { sqlite }` (for tasks on Upstash, `tasks: { storage: { type: 'upstash', upstash: { enablePubSub: true } } }`).

## Step 3: Environment Variables

Set the store's REST URL and token as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (the Upstash integration on Vercel adds them when the store is connected). For manual setup or additional configuration, set them in the Vercel dashboard (**Settings > Environment Variables**) or via the CLI:

```bash
vercel env add UPSTASH_REDIS_REST_URL "https://your-db.upstash.io"
vercel env add UPSTASH_REDIS_REST_TOKEN "your-token"
vercel env add NODE_ENV production
vercel env add LOG_LEVEL info
```

| Variable                   | Description                  | Required         |
| -------------------------- | ---------------------------- | ---------------- |
| `UPSTASH_REDIS_REST_URL`   | Upstash REST endpoint        | If using Upstash |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash authentication token | If using Upstash |
| `NODE_ENV`                 | Runtime environment          | Yes              |
| `LOG_LEVEL`                | Logging verbosity            | No               |

### The server's address

A server that signs people in must know its own address. A production deployment takes the one Vercel names
(`VERCEL_PROJECT_PRODUCTION_URL`: the shortest custom domain, else `<project>.vercel.app`) for signed client logins, as
ChatGPT sends them, for the address a sign-in provider sends people back to, and for the audience of a provider's tokens.
It names itself with `https://`.

Set `FRONTMCP_PUBLIC_URL`:

- when clients use another domain of the project: with `example.com` and `www.example.com`, Vercel names `example.com`, so
  clients of the other one need `FRONTMCP_PUBLIC_URL=https://www.example.com`;
- on a preview deployment people sign in to;
- when "Enable access to System Environment Variables" is off in the project's settings (**Environment Variables**): the
  server does not know its address then.

Keep `VERCEL`, `VERCEL_ENV` and `VERCEL_PROJECT_PRODUCTION_URL` on Vercel. A server elsewhere that gets all three, from an
env file copied from Vercel, takes that address for its own.

## Step 4: Deploy

### Preview Deployment

```bash
vercel
```

Creates a preview deployment with a unique URL for validation.

### Production Deployment

```bash
vercel --prod
```

Deploys to your production domain.

### Custom Domain

```bash
vercel domains add mcp.example.com
```

Configure your DNS provider to point the domain to Vercel. TLS certificates are provisioned automatically.

## Step 5: Verify

```bash
# Health check (FrontMCP serves /healthz by default; /health is a legacy alias)
curl https://your-project.vercel.app/healthz

# Test MCP endpoint
curl -X POST https://your-project.vercel.app/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
```

## Cold Start Notes

Vercel serverless functions experience cold starts after periods of inactivity. To minimize impact:

- The `frontmcp build --target vercel` output is bundled with rspack (CJS) for fast load. Avoid adding unnecessary dependencies.
- Consider Vercel's **Fluid Compute** for latency-sensitive workloads.
- Configure memory in the Vercel dashboard (Project Settings > Functions). The build-generated `.vc-config.json` does not pin memory; Vercel applies project defaults.

### Execution Limits

| Plan            | Default     | Longest     |
| --------------- | ----------- | ----------- |
| Hobby           | 300 seconds | 300 seconds |
| Pro, Enterprise | 300 seconds | 800 seconds |

These are the limits with Fluid compute, the default for new projects ([Vercel's docs](https://vercel.com/docs/fluid-compute)). Raise the limit of one function with `maxDuration`.

### Statelessness

Serverless functions are stateless between invocations. All persistent state must go through Upstash. FrontMCP handles this automatically when `{ provider: 'upstash' }` is configured.

### Background work

FrontMCP hands background tasks, jobs and workflows (`execution: { taskSupport }`, `@Job`, `@Workflow`) to Vercel's `waitUntil`, in a server built with `frontmcp build --target vercel` and in a route of your own. They go on after the answer, up to the function's maximum duration. Work that needs longer belongs in a queue or in [Vercel Workflow](https://vercel.com/docs/workflows), or on a server of its own (see `deploy-to-node`).

## Common Patterns

| Pattern                 | Correct                                                   | Incorrect                                   | Why                                                                     |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------- |
| Build command           | `frontmcp build --target vercel`                          | `tsc` or generic `npm run build`            | The Vercel adapter emits the Build Output API v3 structure              |
| Storage provider config | `{ provider: 'upstash' }`                                 | `{ provider: 'vercel-kv' }`                 | Vercel KV is removed in 2.0 (BC2-052); Upstash serves the same REST API |
| Function entry          | `.vercel/output/functions/index.func/handler.cjs` (auto)  | Hand-written `api/frontmcp.ts`              | The adapter generates the function via Build Output API; no `api/` dir  |
| Routing                 | `.vercel/output/config.json` (auto)                       | Hand-written `rewrites` to `/api/frontmcp`  | The adapter writes `routes: [{ src: '/(.*)', dest: '/index' }]` for you |
| Environment variables   | Set in the Vercel project (or by the Upstash integration) | Hardcode `UPSTASH_REDIS_REST_URL` in source | Tokens stay out of the source and can be rotated                        |

### Bundle-time behavior of serverless builds

- `process.env.NODE_ENV` stays a runtime lookup in the Vercel and Lambda bundles. It is not inlined as `"production"` at build time, so a deployment's own `NODE_ENV` (and the production-only checks that read it) behave the same as on a Node server.
- The optional peers of `@frontmcp/sdk` and `@frontmcp/utils` (`@frontmcp/storage-sqlite`, `@frontmcp/observability`, `@opentelemetry/api`, `@opentelemetry/sdk-trace`, `@upstash/redis`, `ioredis`, `openai`, `@anthropic-ai/sdk`), and `@enclave-vm/core` for the CodeCall and Skilled OpenAPI plugins, are bundled when installed and left as a lazy `require()` when they are not, so a missing optional package no longer fails the build with "Module not found". `better-sqlite3` (a native addon) is always left external. In 1.9.2 a project without `@upstash/redis` failed the `vercel` and `lambda` builds with `Can't resolve '@upstash/redis'`.

## Verification Checklist

**Build**

- [ ] `frontmcp build --target vercel` completes without errors
- [ ] `.vercel/output/functions/index.func/handler.cjs` exists in the build output
- [ ] `.vercel/output/config.json` contains a route from `/(.*)` to `/index`

**Deployment**

- [ ] `vercel` creates a preview deployment without errors
- [ ] `vercel --prod` deploys to the production domain
- [ ] `curl https://your-project.vercel.app/healthz` returns `{"status":"ok"}`

**Storage and Configuration**

- [ ] Upstash store is created and linked to the project
- [ ] `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are present in environment variables
- [ ] `NODE_ENV` is set to `production`

**Production Readiness**

- [ ] Custom domain is configured with DNS pointing to Vercel
- [ ] TLS certificate is provisioned (automatic on Vercel)

## Troubleshooting

| Problem                    | Cause                                                                                | Solution                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Function timeout           | Operation exceeds plan's max duration                                                | Check plan limits (Hobby: 10s, Pro: 60s); upgrade plan or refactor the slow tool                            |
| Upstash connection errors  | Upstash store not connected or env vars missing                                      | Connect the Upstash store to the project; verify `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`    |
| 404 on every route         | Build did not produce `.vercel/output/`                                              | Ensure `frontmcp build --target vercel` ran before `vercel` deploys                                         |
| Bundle too large           | Unnecessary dependencies included                                                    | Review dependencies and remove unused packages to reduce bundle size                                        |
| Cold starts too slow       | Heavy decorator initialization                                                       | Lazy-load providers; defer heavy work until first tool call                                                 |
| 500 `server_misconfigured` | A required secret is missing (`SESSION_SECRET_REQUIRED`, `JWT_SECRET_REQUIRED`, ...) | The response body names the `code` and the remedy; set the variable in Vercel Project Settings and redeploy |

## Examples

| Example                                                                                | Level        | Description                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`vercel-mcp-endpoint-test`](../examples/deploy-to-vercel/vercel-mcp-endpoint-test.md) | Advanced     | Verify a Vercel-deployed FrontMCP server by testing health, tool listing, and tool invocation. The CLI emits the Build Output API v3 structure — there is no `api/frontmcp.ts` to test against; the function lives at `.vercel/output/functions/index.func/handler.cjs` and is routed via `.vercel/output/config.json`. |
| [`vercel-with-upstash`](../examples/deploy-to-vercel/vercel-with-upstash.md)           | Basic        | Deploy a FrontMCP server to Vercel serverless functions with Upstash for session persistence. The CLI emits the full Build Output API v3 structure for you — you do **not** author `api/frontmcp.ts` and you do **not** add a `rewrites` block.                                                                         |
| [`vercel-with-skills-cache`](../examples/deploy-to-vercel/vercel-with-skills-cache.md) | Intermediate | Deploy a FrontMCP server to Vercel with skills enabled and KV-backed skill caching. The CLI handles the Build Output API v3 emission for you — your job is to configure the server and provision Upstash.                                                                                                               |

> See all examples in [`examples/deploy-to-vercel/`](../examples/deploy-to-vercel/)

## Reference

- **Vercel Build Output API v3:** https://vercel.com/docs/build-output-api/v3
- **Related skills:** `deploy-to-node`, `deploy-to-lambda`
