---
name: production-cloudflare
description: Checklist for deploying FrontMCP to Cloudflare Workers with KV and Durable Objects
---

# Production Readiness: Cloudflare Workers

Target-specific checklist for deploying FrontMCP to Cloudflare Workers.

> Run the `common-checklist` first, then use this checklist for Cloudflare-specific items.

## Wrangler Configuration

- [ ] `wrangler.toml` is configured with correct routes and bindings
- [ ] `frontmcp build --target cloudflare` produces the correct output
- [ ] Environment variables are set via `wrangler secret put` or dashboard
- [ ] Custom domain or `*.workers.dev` subdomain is configured for CORS

## Workers Runtime

- [ ] Node.js APIs are limited to those `nodejs_compat` serves at the Worker's `compatibility_date`; no native modules
- [ ] Crypto goes through `@frontmcp/utils` or Web APIs
- [ ] Worker size is within Workers limits (< 64 MiB uncompressed)
- [ ] The build lists every `{ file }` widget and skill file the server needs, and has no `not bundled` line
- [ ] No `eval()` or dynamic `Function()` (prohibited in Workers)
- [ ] Async I/O only — no synchronous blocking operations

## Storage

- [ ] Sessions, if clients need them, are on with `deployments[].sessions`: they live in the session Durable Object only
- [ ] With `local` or `remote` auth, `deployments[].authStore` or `auth.tokenStorage` keeps the sign-ins in a Durable Object or D1
- [ ] Rate limits count in a Durable Object, D1 or Upstash (`throttle.storage`), not KV
- [ ] `CachePlugin` keeps its results in KV, D1, a Durable Object or Upstash
- [ ] No file system access (Workers have no filesystem; `frontmcp build` bundles `{ file }` widgets and skill files)
- [ ] R2 is used for blob/file storage if needed

## Performance

- [ ] The Worker starts within 1 second, the platform's limit
- [ ] No heavy initialization at module scope
- [ ] Lazy-load dependencies
- [ ] Request handling completes within CPU time limits

## Scaling

- [ ] Stateless design (Workers are ephemeral)
- [ ] Durable Objects used for stateful coordination (if needed)
- [ ] No in-memory caching between requests (use KV instead)

## CI/CD

- [ ] `wrangler.toml` environment configs for staging/production, each with its own `vars` and bindings: wrangler hands neither down from the top level, where the build writes its bindings
- [ ] Secrets set via `wrangler secret put`
- [ ] Deploy with `wrangler deploy` (not manual upload)
- [ ] Tail logs: `wrangler tail` for production debugging

## Examples

| Example                                                                                           | Level        | Description                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`durable-objects-state`](../examples/production-cloudflare/durable-objects-state.md)             | Advanced     | Shows how to use Cloudflare Durable Objects for stateful coordination alongside the stateless Workers runtime, with KV for cache and R2 for blob storage.                                                                                             |
| [`workers-runtime-constraints`](../examples/production-cloudflare/workers-runtime-constraints.md) | Intermediate | Shows how to write tools that are compatible with the Cloudflare Workers runtime: no Node.js APIs, no eval, only async I/O, and using Web APIs.                                                                                                       |
| [`wrangler-config`](../examples/production-cloudflare/wrangler-config.md)                         | Basic        | Checklist for verifying the `wrangler.toml` produced by `frontmcp build --target cloudflare` is production-ready. **Note:** configuration authoring lives in `frontmcp-deployment → references/deploy-to-cloudflare.md`; this file is checklist-only. |

> See all examples in [`examples/production-cloudflare/`](../examples/production-cloudflare/)
