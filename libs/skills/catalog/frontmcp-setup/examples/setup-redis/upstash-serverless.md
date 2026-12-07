---
name: upstash-serverless
reference: setup-redis
level: intermediate
description: 'Configure a FrontMCP server with Upstash as the session store for serverless deployment.'
tags: [setup, upstash, redis, vercel, session, transport]
features:
  - "`provider: 'upstash'` for managed Redis-compatible storage on Vercel"
  - "`transport: { protocol: 'modern' }` required for Streamable HTTP on serverless"
  - '`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` set in the Vercel project for production'
  - 'Explicit `url` and `token` fields for local testing outside Vercel'
---

# Upstash for Serverless Deployment

Configure a FrontMCP server with Upstash as the session store for serverless deployment.

## Code

```typescript
// src/main.ts
import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-vercel-server', version: '0.1.0' },
  apps: [
    /* ... */
  ],
  transport: { protocol: 'modern' },
  redis: {
    provider: 'upstash',
    keyPrefix: 'mcp:',
    defaultTtlMs: 3600000,
  },
})
export default class Server {}
```

For testing Upstash locally with explicit credentials:

```typescript
// src/main.ts (local testing variant)
import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-vercel-server', version: '0.1.0' },
  apps: [
    /* ... */
  ],
  transport: { protocol: 'modern' },
  redis: {
    provider: 'upstash',
    url: process.env['UPSTASH_REDIS_REST_URL'],
    token: process.env['UPSTASH_REDIS_REST_TOKEN'],
    keyPrefix: 'mcp:',
  },
})
export default class Server {}
```

```env
# .env.local (for local testing; set the same in the Vercel project for production)
UPSTASH_REDIS_REST_URL=https://your-db.upstash.io
UPSTASH_REDIS_REST_TOKEN=your-token
```

## What This Demonstrates

- `provider: 'upstash'` for managed Redis-compatible storage on Vercel
- `transport: { protocol: 'modern' }` required for Streamable HTTP on serverless
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` set in the Vercel project for production
- Explicit `url` and `token` fields for local testing outside Vercel

## Related

- See `setup-redis` for Docker provisioning and hybrid pub/sub with Upstash
