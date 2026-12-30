---
name: wrangler-config
reference: production-cloudflare
level: basic
description: 'Checklist for verifying the `wrangler.toml` produced by `frontmcp build --target cloudflare` is production-ready. **Note:** configuration authoring lives in `frontmcp-deployment → references/deploy-to-cloudflare.md`; this file is checklist-only.'
tags:
  - production
  - cloudflare
  - cache
  - session
  - wrangler
  - checklist
features:
  - Verify `main = "dist/cloudflare/index.js"` (the build adapter writes this — never override)
  - Verify the bindings of the session Durable Object and of the stores exist
  - Verify staging / production environment configs are separated
  - Verify secrets are NOT in `wrangler.toml` — use `wrangler secret put`
---

# Wrangler Configuration: Production-Readiness Checklist

Checklist for verifying the `wrangler.toml` produced by `frontmcp build --target cloudflare` is production-ready. **Note:** configuration authoring lives in `frontmcp-deployment → references/deploy-to-cloudflare.md`; this file is checklist-only.

## Build artifact checks

- [ ] `frontmcp build --target cloudflare` runs cleanly with no warnings
- [ ] The build adapter wrote `main = "dist/cloudflare/index.js"` to `wrangler.toml` — **do not hand-edit this line**; the adapter overwrites it on every build (PR #374 — overriding silently breaks `wrangler deploy`)
- [ ] `dist/cloudflare/index.js` exists after build and is what `wrangler deploy` uploads
- [ ] No hand-written `src/worker.ts` with a fictional `createCloudflareHandler(...)` — the build emits the entry; your code stays the decorated `@FrontMcp` class
- [ ] Worker size is < 64 MiB uncompressed (Workers limit on every plan)

## Routes & domains

- [ ] `routes = [{ pattern = "<host>/*", zone_name = "<zone>" }]` set for the right hostnames
- [ ] Custom domain or `*.workers.dev` subdomain matches what `http.cors.origin` accepts in your `@FrontMcp` config
- [ ] Separate `[env.staging]` and `[env.production]` blocks with distinct names + routes, and with their own `vars`, `durable_objects`, `kv_namespaces` and `d1_databases`: the build writes its bindings at the top level, and wrangler doesn't hand them down to an environment

## KV / Durable Objects / R2

- [ ] With `deployments[].sessions`, `[[durable_objects.bindings]]` binds `FRONTMCP_SESSIONS` to `FrontMcpSession`, and a `[[migrations]]` entry creates the class (the build writes both). Sessions are never kept in KV or D1
- [ ] The binding of each store in the config exists: `FRONTMCP_KV`, `FRONTMCP_DB`, `FRONTMCP_STORE` (`deployments[].storage`) and `FRONTMCP_AUTH_STORE` (`deployments[].authStore`)
- [ ] `CachePlugin` with `type: 'storage'` has its KV, D1 or Durable Object binding
- [ ] Rate limits and sign-ins are not in KV, which has no atomic counters or compare-and-set
- [ ] R2 binding exists if the server reads/writes blobs (no filesystem in Workers)

## Secrets & environment

- [ ] No secrets in `wrangler.toml` — all set via `wrangler secret put <NAME>`
- [ ] With `deployments[].sessions`, the secret `MCP_SESSION_SECRET` is set for clients on a protocol version before 2026-07-28: `wrangler secret put MCP_SESSION_SECRET`
- [ ] `[vars]` block contains only non-sensitive config (region names, feature flags)
- [ ] `compatibility_date` set to a recent date and locked (the build defaults to `2024-11-11`, late enough for `nodejs_compat_v2` and for Upstash; later dates enable more Node.js APIs)
- [ ] `compatibility_flags` includes `nodejs_compat` — the build emits it automatically; without it the deployed Worker fails to boot (`require()`/`node:*` are unavailable)

## Deploy & observability

- [ ] Deploy with `wrangler deploy --env production` if `wrangler.toml` has environments; the output lists every binding of the Worker
- [ ] `wrangler tail` works against the production worker for live debugging
- [ ] Dashboard shows recent successful deploys

## What This Demonstrates

- Verify `main = "dist/cloudflare/index.js"` (the build adapter writes this — never override)
- Verify the bindings of the session Durable Object and of the stores exist
- Verify staging / production environment configs are separated
- Verify secrets are NOT in `wrangler.toml` — use `wrangler secret put`

## Related

- Configuration source of truth: `frontmcp-deployment/references/deploy-to-cloudflare.md`
- Build adapter source: `libs/cli/src/commands/build/adapters/cloudflare.ts`
- See `production-cloudflare` for the Cloudflare runtime / scaling checklist
