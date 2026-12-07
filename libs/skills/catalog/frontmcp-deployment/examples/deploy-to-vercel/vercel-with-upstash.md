---
name: vercel-with-upstash
reference: deploy-to-vercel
level: basic
description: Deploy a FrontMCP server to Vercel serverless functions with Upstash for session persistence. The CLI emits the full Build Output API v3 structure for you — you do **not** author `api/frontmcp.ts` and you do **not** add a `rewrites` block.
tags:
  - deployment
  - upstash
  - vercel
  - session
  - performance
  - serverless
features:
  - "Configuring `{ provider: 'upstash' }` for automatic Upstash session storage"
  - Letting the CLI produce the Build Output API v3 structure (no manual `api/` directory or `rewrites`)
  - Deploying with `vercel --prod` after the build emits `.vercel/output/`
---

# Deploy to Vercel with KV Storage

Deploy a FrontMCP server to Vercel serverless functions with Upstash for session persistence. The CLI emits the full Build Output API v3 structure for you — you do **not** author `api/frontmcp.ts` and you do **not** add a `rewrites` block.

## Code

```typescript
// src/main.ts
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'greet',
  description: 'Greet a user',
  inputSchema: { name: z.string() },
})
class GreetTool extends ToolContext {
  async execute(input: { name: string }) {
    return { content: [{ type: 'text' as const, text: `Hello, ${input.name}!` }] };
  }
}

@App({ name: 'MyApp', tools: [GreetTool] })
class MyApp {}

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: { provider: 'upstash' },
})
export default class MyServer {}
```

```json
// vercel.json — written for you by `frontmcp build --target vercel`.
// buildCommand/installCommand are detected from your lockfile.
{
  "version": 2,
  "buildCommand": "yarn frontmcp build --target vercel",
  "installCommand": "yarn install"
}
```

```bash
# Build for Vercel — emits .vercel/output/functions/index.func/handler.cjs
# plus .vercel/output/config.json with the catch-all route.
frontmcp build --target vercel

# Preview deployment
vercel

# Production deployment
vercel --prod

# Verify (FrontMCP serves /healthz by default)
curl https://your-project.vercel.app/healthz
```

## What This Demonstrates

- Configuring `{ provider: 'upstash' }` for automatic Upstash session storage
- Letting the CLI produce the Build Output API v3 structure (no manual `api/` directory or `rewrites`)
- Deploying with `vercel --prod` after the build emits `.vercel/output/`

## Related

- See `deploy-to-vercel` for KV provisioning, environment variables, and cold start optimization

> **Tasks and elicitation on Upstash:** the `redis` option's Upstash store runs without pub/sub, so background tasks and elicitation do not use it. The server still starts — tasks are skipped with a `[tasks]` startup warning unless `tasks: { enabled: true }` is set (which keeps `TaskStoreNotSupportedError`), and elicitation throws `ElicitationNotSupportedError` only when its store actually resolves to Upstash. Give tasks their own backend with `tasks: { redis }` or `tasks: { sqlite }` (an explicit backend ignores the ambient `UPSTASH_REDIS_REST_URL`).
