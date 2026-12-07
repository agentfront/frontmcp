---
name: vercel-with-skills-cache
reference: deploy-to-vercel
level: intermediate
description: Deploy a FrontMCP server to Vercel with skills enabled and KV-backed skill caching. The CLI handles the Build Output API v3 emission for you — your job is to configure the server and provision Upstash.
tags:
  - deployment
  - upstash
  - vercel
  - cache
  - skills
features:
  - Enabling skills cache backed by Upstash with a 60-second TTL
  - Setting environment variables via `vercel env add` instead of hardcoding in source
  - Letting the CLI emit the Build Output API v3 structure rather than hand-authoring `api/frontmcp.ts`
---

# Vercel Deployment with Skills Cache

Deploy a FrontMCP server to Vercel with skills enabled and KV-backed skill caching. The CLI handles the Build Output API v3 emission for you — your job is to configure the server and provision Upstash.

## Code

```typescript
// src/main.ts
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
      // Reads UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN; pass url and token to set them here instead
      redis: { provider: 'upstash' },
      ttlMs: 60000,
    },
  },
})
export default class MyServer {}
```

```bash
# Set environment variables via Vercel CLI (or connect the Upstash store
# from the Vercel Marketplace, which adds its REST URL and token)
vercel env add UPSTASH_REDIS_REST_URL "https://your-db.upstash.io"
vercel env add UPSTASH_REDIS_REST_TOKEN "your-token"
vercel env add NODE_ENV production
vercel env add LOG_LEVEL info
```

```json
// vercel.json — written by `frontmcp build --target vercel` from your lockfile.
// Do not add functions/rewrites referencing api/frontmcp.* (no such file).
{
  "version": 2,
  "buildCommand": "yarn frontmcp build --target vercel",
  "installCommand": "yarn install"
}
```

```bash
# Build, then deploy to production
frontmcp build --target vercel
vercel --prod

# Add a custom domain
vercel domains add mcp.example.com
```

## What This Demonstrates

- Enabling skills cache backed by Upstash with a 60-second TTL
- Setting environment variables via `vercel env add` instead of hardcoding in source
- Letting the CLI emit the Build Output API v3 structure rather than hand-authoring `api/frontmcp.ts`

## Related

- See `deploy-to-vercel` for the full deployment guide including cold start notes and execution limits
