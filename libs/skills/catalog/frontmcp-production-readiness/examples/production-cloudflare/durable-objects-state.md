---
name: durable-objects-state
reference: production-cloudflare
level: advanced
description: 'Shows how to use Cloudflare Durable Objects for stateful coordination alongside the stateless Workers runtime, with KV for cache and R2 for blob storage.'
tags: [production, cloudflare, cache, throttle, durable, objects]
features:
  - 'Counting rate limits in a Durable Object (`throttle.storage`), which every isolate of the Worker reaches'
  - 'Caching tool results in KV with `CachePlugin`'
  - 'Using R2 for blob/file storage through `this.workerEnv`, since Workers have no filesystem'
  - 'Letting the build write the KV and Durable Object bindings, and adding the R2 binding by hand'
---

# Stateful Coordination with Durable Objects

Shows how to use Cloudflare Durable Objects for stateful coordination alongside the stateless Workers runtime, with KV for cache and R2 for blob storage.

## Code

```ts
// frontmcp.config.ts — the build writes the KV and Durable Object bindings of `storage` into wrangler.toml and
// exports the Durable Object class from the Worker. Needs @frontmcp/edge.
export default {
  name: 'stateful-mcp-worker',
  entry: './src/main.ts',
  deployments: [
    {
      target: 'cloudflare',
      wrangler: { name: 'stateful-mcp-worker' },
      storage: { kv: { id: 'your-kv-namespace-id' }, durableObject: {} },
    },
  ],
};
```

```toml
# wrangler.toml — add your own bindings to the file; builds keep them
[[r2_buckets]]
binding = "FILES"
bucket_name = "mcp-files"
```

```typescript
// src/main.ts
import CachePlugin from '@frontmcp/plugin-cache';
import { App, FrontMcp } from '@frontmcp/sdk';

import { ConvertCurrencyTool } from './tools/convert-currency.tool';
import { UploadFileTool } from './tools/upload-file.tool';

@App({ id: 'files', name: 'Files', tools: [ConvertCurrencyTool, UploadFileTool] })
class FilesApp {}

@FrontMcp({
  info: { name: 'stateful-mcp-worker', version: '1.0.0' },
  apps: [FilesApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'public' }, // open to anyone; see configure-auth-modes for the others
  // One Durable Object counts for every isolate, atomically; KV can't count
  throttle: { enabled: true, storage: { type: 'cloudflare-durable-object' } },
  // The rates are the same for every caller, so all share one entry
  plugins: [CachePlugin.init({ type: 'storage', storage: { type: 'cloudflare-kv' }, keyByIdentity: false })],
})
export default class StatefulServer {}
```

```typescript
// src/tools/convert-currency.tool.ts
import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'convert_currency',
  description: 'Convert an amount from euros',
  inputSchema: { amount: z.number(), to: z.string() },
  cache: { ttl: 300 }, // kept in KV
  rateLimit: { maxRequests: 60, windowMs: 60_000, partitionBy: 'caller' }, // counted in the Durable Object
})
export class ConvertCurrencyTool extends ToolContext {
  async execute(input: { amount: number; to: string }) {
    const response = await this.fetch(`https://rates.example.com/v1/EUR/${encodeURIComponent(input.to)}`);
    const { rate } = await response.json();
    return { amount: input.amount * rate, currency: input.to };
  }
}
```

```typescript
// src/tools/upload-file.tool.ts
import { Tool, ToolContext, z } from '@frontmcp/sdk';
import { randomUUID } from '@frontmcp/utils';

// Or R2Bucket from @cloudflare/workers-types
type FileBucket = { put(key: string, value: string): Promise<{ size: number }> };

@Tool({
  name: 'upload_file',
  description: 'Upload a text file to R2 object storage',
  inputSchema: { content: z.string().min(1).describe('File content') },
  outputSchema: { key: z.string(), size: z.number() },
})
export class UploadFileTool extends ToolContext {
  async execute(input: { content: string }) {
    const bucket = this.workerEnv?.['FILES'] as FileBucket;
    const key = `uploads/${randomUUID()}.txt`;
    const stored = await bucket.put(key, input.content);
    return { key, size: stored.size };
  }
}
```

## What This Demonstrates

- Counting rate limits in a Durable Object (`throttle.storage`), which every isolate of the Worker reaches
- Caching tool results in KV with `CachePlugin`
- Using R2 for blob/file storage through `this.workerEnv`, since Workers have no filesystem
- Letting the build write the KV and Durable Object bindings, and adding the R2 binding by hand

## Related

- See `production-cloudflare` for the full storage and scaling checklist
- See `deploy-to-cloudflare` for the stores on KV, D1 and Durable Objects
