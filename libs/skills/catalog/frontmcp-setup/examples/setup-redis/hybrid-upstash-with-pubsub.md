---
name: hybrid-upstash-with-pubsub
reference: setup-redis
level: advanced
description: 'Use Upstash for session storage and a separate Redis instance for pub/sub resource subscriptions in distributed multi-instance deployments.'
tags: [setup, upstash, redis, vercel, session, hybrid]
features:
  - 'Upstash handles sessions (`redis` config) while a real Redis handles pub/sub (`pubsub` config)'
  - "The `redis` option's Upstash store has no pub/sub, so a separate Redis instance is required for distributed setups"
  - 'Resource subscriptions across multiple server instances rely on the `pubsub` config for cross-instance notifications (single-instance servers use in-memory subscriptions automatically)'
  - "The `pubsub` field accepts `provider: 'redis'` only (no Upstash support)"
---

# Hybrid Upstash with Redis Pub/Sub

Use Upstash for session storage and a separate Redis instance for pub/sub resource subscriptions in distributed multi-instance deployments.

> **Note:** Single-server deployments (stdio, binary, or single-instance HTTP) do not need pub/sub — resource subscriptions work in-memory out of the box.

## Code

```typescript
// src/main.ts
import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-hybrid-server', version: '0.1.0' },
  apps: [
    /* ... */
  ],
  transport: { protocol: 'modern' },
  redis: {
    provider: 'upstash',
    keyPrefix: 'mcp:',
  },
  pubsub: {
    provider: 'redis',
    host: process.env['REDIS_PUBSUB_HOST'] ?? 'localhost',
    port: parseInt(process.env['REDIS_PUBSUB_PORT'] ?? '6379', 10),
    password: process.env['REDIS_PUBSUB_PASSWORD'],
  },
})
export default class Server {}
```

```typescript
// src/resources/live-metrics.resource.ts
import { Resource, ResourceContext } from '@frontmcp/sdk';

@Resource({
  uri: 'metrics://live',
  name: 'Live Metrics',
  mimeType: 'application/json',
})
export default class LiveMetricsResource extends ResourceContext {
  async read() {
    return { contents: [{ uri: 'metrics://live', text: '{"cpu":45,"memory":72}' }] };
  }
}
```

```env
# .env
REDIS_PUBSUB_HOST=redis.internal
REDIS_PUBSUB_PORT=6379
REDIS_PUBSUB_PASSWORD=secret
```

## What This Demonstrates

- Upstash handles sessions (`redis` config) while a real Redis handles pub/sub (`pubsub` config)
- The `redis` option's Upstash store has no pub/sub, so a separate Redis instance is required for distributed setups
- Resource subscriptions across multiple server instances rely on the `pubsub` config for cross-instance notifications (single-instance servers use in-memory subscriptions automatically)
- The `pubsub` field accepts `provider: 'redis'` only (no Upstash support)

## Related

- See `setup-redis` for single-provider Redis setups and session store factory usage
