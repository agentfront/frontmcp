---
name: basic-worker-deploy
reference: deploy-to-cloudflare
level: basic
description: 'Deploy a FrontMCP server to Cloudflare Workers with a minimal configuration.'
tags: [deployment, cloudflare, transport, local, worker]
features:
  - 'A minimal FrontMCP server configured for Cloudflare Workers with SSE transport'
  - 'The `wrangler.toml` configuration with `main` pointing to the build output'
  - 'Using `wrangler dev` for local testing before deploying with `wrangler deploy`'
---

# Basic Cloudflare Workers Deployment

Deploy a FrontMCP server to Cloudflare Workers with a minimal configuration.

## Code

```typescript
// src/main.ts
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'echo',
  description: 'Echo back the input',
  inputSchema: { message: z.string() },
})
class EchoTool extends ToolContext {
  async execute(input: { message: string }) {
    return { content: [{ type: 'text' as const, text: input.message }] };
  }
}

@App({ name: 'MyApp', tools: [EchoTool] })
class MyApp {}

@FrontMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [MyApp],
  auth: { mode: 'public' }, // open to anyone; see configure-auth-modes for the others
  transport: {
    protocol: 'legacy',
  },
})
class MyServer {}

export default MyServer;
```

```toml
# wrangler.toml — the first build writes it, with name and compatibility_date
# from frontmcp.config.deployments[].wrangler. Later builds rewrite main, add
# missing compatibility_flags, and keep the rest. nodejs_compat is always
# there: the SDK uses Node builtins, so without it the Worker fails to boot.
name = "frontmcp-worker"
main = "dist/cloudflare/index.js"
compatibility_date = "2024-11-11"
compatibility_flags = ["nodejs_compat", "nodejs_compat_populate_process_env"]
```

```bash
# Build for Cloudflare Workers
frontmcp build --target cloudflare

# Preview locally
wrangler dev

# Deploy to production; clients on a protocol version before 2026-07-28 need the secret
wrangler secret put MCP_SESSION_SECRET
wrangler deploy

# Verify (FrontMCP serves /healthz by default)
curl https://frontmcp-worker.your-subdomain.workers.dev/healthz
```

## What This Demonstrates

- A minimal FrontMCP server configured for Cloudflare Workers with SSE transport
- The `wrangler.toml` configuration with `main` pointing to the build output
- Using `wrangler dev` for local testing before deploying with `wrangler deploy`

## Related

- See `deploy-to-cloudflare` for KV storage, D1, bundle size limits, and troubleshooting
