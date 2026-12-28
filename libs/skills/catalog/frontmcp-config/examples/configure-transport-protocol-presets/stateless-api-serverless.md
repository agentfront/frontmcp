---
name: stateless-api-serverless
reference: configure-transport-protocol-presets
level: intermediate
description: 'Use the stateless-api preset for Vercel, Lambda, or Cloudflare Workers.'
tags: [config, vercel, lambda, cloudflare, session, transport]
features:
  - "The `'stateless-api'` preset disables SSE, streaming, and sessions entirely"
  - 'Each request is standalone with no server-side state'
  - 'No `sessionMode` needed: sessions follow the protocol preset'
  - 'For Vercel, Lambda, and Cloudflare Workers without `deployments[].sessions`'
---

# Stateless API Preset for Serverless

Use the stateless-api preset for Vercel, Lambda, or Cloudflare Workers.

## Code

```typescript
// src/main.ts
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'translate',
  description: 'Translate text between languages',
  inputSchema: {
    text: z.string(),
    targetLang: z.string(),
  },
  outputSchema: { translated: z.string() },
})
class TranslateTool extends ToolContext {
  async execute(input: { text: string; targetLang: string }) {
    return { translated: `[${input.targetLang}] ${input.text}` };
  }
}

@App({
  name: 'translate-api',
  tools: [TranslateTool],
})
class TranslateApp {}

@FrontMcp({
  info: { name: 'serverless-translate', version: '1.0.0' },
  apps: [TranslateApp],
  auth: { mode: 'public' }, // open to anyone; see configure-auth-modes for the others
  transport: {
    protocol: 'stateless-api',
  },
})
class Server {}
// Enables: Stateless HTTP only
// Flags: { sse: false, streamable: false, json: false, stateless: true, legacy: false, strictSession: false }
```

On a Cloudflare Worker, clients on a protocol version before 2026-07-28 also need the secret `MCP_SESSION_SECRET`: `npx wrangler secret put MCP_SESSION_SECRET`.

## What This Demonstrates

- The `'stateless-api'` preset disables SSE, streaming, and sessions entirely
- Each request is standalone with no server-side state
- No `sessionMode` needed: sessions follow the protocol preset
- For Vercel, Lambda, and Cloudflare Workers without `deployments[].sessions`

## Related

- See `configure-transport-protocol-presets` for all preset definitions
- See `configure-transport` for full transport configuration
