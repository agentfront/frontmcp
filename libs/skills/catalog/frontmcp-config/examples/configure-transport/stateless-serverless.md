---
name: stateless-serverless
reference: configure-transport
level: basic
description: 'Configure stateless transport for Vercel, Lambda, or Cloudflare deployments.'
tags: [config, vercel, lambda, cloudflare, session, transport]
features:
  - 'Serving without sessions: whether the server keeps sessions follows `transport.protocol` (`sessionMode` is removed in 2.0)'
  - "Using the `'stateless-api'` preset: no SSE, no streaming, pure request/response"
  - 'Each request is standalone with no server-side state between invocations'
  - 'For Vercel, Lambda, and Cloudflare Workers without `deployments[].sessions`'
---

# Stateless Transport for Serverless

Configure stateless transport for Vercel, Lambda, or Cloudflare deployments.

## Code

```typescript
// src/main.ts
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'convert_currency',
  description: 'Convert between currencies',
  inputSchema: {
    amount: z.number(),
    from: z.string(),
    to: z.string(),
  },
  outputSchema: { result: z.number(), rate: z.number() },
})
class ConvertCurrencyTool extends ToolContext {
  async execute(input: { amount: number; from: string; to: string }) {
    const rate = 1.1;
    return { result: input.amount * rate, rate };
  }
}

@App({
  name: 'currency-api',
  tools: [ConvertCurrencyTool],
})
class CurrencyApp {}

@FrontMcp({
  info: { name: 'serverless-server', version: '1.0.0' },
  apps: [CurrencyApp],
  auth: { mode: 'public' }, // open to anyone; see configure-auth-modes for the others
  transport: {
    protocol: 'stateless-api',
  },
})
class Server {}
```

On a Cloudflare Worker, clients on a protocol version before 2026-07-28 also need the secret `MCP_SESSION_SECRET`: `npx wrangler secret put MCP_SESSION_SECRET`.

## What This Demonstrates

- Serving without sessions: whether the server keeps sessions follows `transport.protocol` (`sessionMode` is removed in 2.0)
- Using the `'stateless-api'` preset: no SSE, no streaming, pure request/response
- Each request is standalone with no server-side state between invocations
- For Vercel, Lambda, and Cloudflare Workers without `deployments[].sessions`

## Related

- See `configure-transport` for the full transport configuration reference
- See `configure-transport-protocol-presets` for all preset options
