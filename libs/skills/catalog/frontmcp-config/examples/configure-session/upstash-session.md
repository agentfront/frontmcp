---
name: upstash-session
reference: configure-session
level: intermediate
description: 'Configure Upstash for session storage in serverless Vercel deployments.'
tags: [config, upstash, vercel, session, transport, serverless]
features:
  - "Using `provider: 'upstash'` for Vercel platform deployments"
  - "Set the store's REST URL and token as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the Vercel project (the Upstash integration on Vercel adds them), or pass them as `url` and `token`"
  - 'Combining with `stateless-api` transport preset for serverless execution'
  - 'No explicit host/port needed -- Upstash uses REST API under the hood'
---

# Upstash Session Store

Configure Upstash for session storage in serverless Vercel deployments.

## Code

```typescript
// src/server.ts
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ name: 'my-app' })
class MyApp {}

@FrontMcp({
  info: { name: 'vercel-server', version: '1.0.0' },
  apps: [MyApp],
  redis: {
    provider: 'upstash',
    // url and token default to UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN
  },
  transport: {
    protocol: 'stateless-api',
  },
})
class Server {}
```

## What This Demonstrates

- Using `provider: 'upstash'` for Vercel platform deployments
- Set the store's REST URL and token as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the Vercel project (the Upstash integration on Vercel adds them), or pass them as `url` and `token`
- Combining with `stateless-api` transport preset for serverless execution
- No explicit host/port needed -- Upstash uses REST API under the hood

## Related

- See `configure-session` for all session storage options
- See `configure-transport` for transport protocol configuration
