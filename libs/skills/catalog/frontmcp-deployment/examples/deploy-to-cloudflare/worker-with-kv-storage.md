---
name: worker-with-kv-storage
reference: deploy-to-cloudflare
level: intermediate
description: 'Deploy a FrontMCP server to Cloudflare Workers that caches in KV, remembers in D1 and counts rate limits in a Durable Object.'
tags: [deployment, cloudflare, cli, worker, kv, d1, durable-objects]
features:
  - 'Listing the KV namespace, D1 database and Durable Object in `deployments[].storage`, so the build writes their bindings'
  - "Picking each store by `type`: `'cloudflare-kv'`, `'cloudflare-d1'`, `'cloudflare-durable-object'`"
  - 'Using `wrangler secret put` for sensitive values instead of `[vars]` (which are visible in plaintext)'
---

# Cloudflare Worker with KV, D1 and Durable Object Stores

Deploy a FrontMCP server to Cloudflare Workers that caches in KV, remembers in D1 and counts rate limits in a Durable Object.

## Code

```typescript
// src/main.ts
import CachePlugin from '@frontmcp/plugin-cache';
import RememberPlugin from '@frontmcp/plugin-remember';
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'lookup_rate',
  description: 'Look up an exchange rate',
  inputSchema: { currency: z.string() },
  cache: { ttl: 300 },
  rateLimit: { maxRequests: 60, windowMs: 60_000 },
})
class LookupRateTool extends ToolContext {
  async execute(input: { currency: string }) {
    const response = await this.fetch(`https://rates.example.com/v1/${input.currency}`);
    return { content: [{ type: 'text' as const, text: await response.text() }] };
  }
}

@Tool({ name: 'set_home_currency', description: 'Remember the home currency', inputSchema: { currency: z.string() } })
class SetHomeCurrencyTool extends ToolContext {
  async execute(input: { currency: string }) {
    await this.remember.set('home-currency', input.currency, { scope: 'user' });
    return { content: [{ type: 'text' as const, text: `Home currency: ${input.currency}` }] };
  }
}

@App({ name: 'RatesApp', tools: [LookupRateTool, SetHomeCurrencyTool] })
class RatesApp {}

@FrontMcp({
  info: { name: 'rates-worker', version: '1.0.0' },
  apps: [RatesApp],
  http: { entryPath: '/mcp' },
  // Remember's 'user' scope needs a signed-in caller
  auth: {
    mode: 'transparent',
    provider: 'https://auth.example.com',
    expectedAudience: 'https://rates.example.com/mcp',
  },
  throttle: { enabled: true, storage: { type: 'cloudflare-durable-object' } },
  plugins: [
    CachePlugin.init({ type: 'storage', storage: { type: 'cloudflare-kv' } }),
    RememberPlugin.init({ type: 'storage', storage: { type: 'cloudflare-d1' } }),
  ],
})
class RatesServer {}

export default RatesServer;
```

```ts
// frontmcp.config.ts
export default {
  name: 'rates-worker',
  deployments: [
    {
      target: 'cloudflare',
      wrangler: { name: 'rates-worker' },
      storage: {
        kv: { id: 'your-kv-namespace-id' },
        d1: { databaseName: 'rates', databaseId: 'your-d1-database-id' },
        durableObject: {},
      },
    },
  ],
};
```

```toml
# wrangler.toml, as `frontmcp build --target cloudflare` writes it
name = "rates-worker"
main = "dist/cloudflare/index.js"
compatibility_date = "2024-11-11"
compatibility_flags = ["nodejs_compat", "nodejs_compat_populate_process_env"]

[[durable_objects.bindings]]
name = "FRONTMCP_STORE"
class_name = "FrontMcpStore"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["FrontMcpStore"]

[[kv_namespaces]]
binding = "FRONTMCP_KV"
id = "your-kv-namespace-id"

[[d1_databases]]
binding = "FRONTMCP_DB"
database_name = "rates"
database_id = "your-d1-database-id"
```

```bash
# The stores' bindings need @frontmcp/edge in the project
npm install @frontmcp/edge

# Create the KV namespace and the D1 database, and copy their ids into frontmcp.config.ts
# (or leave the ids out and wrangler creates them on the first deploy)
npx wrangler kv namespace create FRONTMCP_KV
npx wrangler d1 create rates

# Build: this writes wrangler.toml, which the next commands read
npx frontmcp build --target cloudflare

# Store secrets securely (not in [vars]); MCP_SESSION_SECRET is for clients on a protocol version before 2026-07-28
npx wrangler secret put REMEMBER_SECRET
npx wrangler secret put MCP_SESSION_SECRET

npx wrangler deploy
```

## What This Demonstrates

- Listing the KV namespace, D1 database and Durable Object in `deployments[].storage`, so the build writes their bindings
- Picking each store by `type`: `'cloudflare-kv'`, `'cloudflare-d1'`, `'cloudflare-durable-object'`
- Using `wrangler secret put` for sensitive values instead of `[vars]` (which are visible in plaintext)

## Related

- See `deploy-to-cloudflare` for the store support table, sessions, bundle size limits and the other storage options
