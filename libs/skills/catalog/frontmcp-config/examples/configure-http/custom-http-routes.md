---
name: custom-http-routes
reference: configure-http
level: intermediate
description: 'Mount first-class custom HTTP routes (download, secret-validation POST, auth-gated webhook) on the MCP listener via http.routes.'
tags: [config, http, routes, custom, webhook, download, auth]
features:
  - 'Registering custom HTTP endpoints with `http.routes` — no tool/resource/prompt needed'
  - 'A POST endpoint that validates a user-entered secret server-side (the `/connect-env` pattern)'
  - 'Web-standard `fetch` routes, the default style in 2.0, with their own Content-Type for binary delivery'
  - 'Gating a route behind the MCP `session:verify` flow with `auth: true`'
  - 'Avoiding reserved paths (`/sse`, `/message`, `/oauth/*`, `/.well-known/*`, `/health`, `/metrics`)'
---

# Custom HTTP Routes

Mount first-class custom HTTP routes (download, secret-validation POST, auth-gated webhook) on the MCP listener via http.routes.

## Code

```typescript
// src/server.ts
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ name: 'my-app' })
class MyApp {}

@FrontMcp({
  info: { name: 'routes-server', version: '1.0.0' },
  apps: [MyApp],
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  http: {
    port: Number(process.env['PORT']) || 3000,
    routes: [
      // 1. Public binary download. The Response carries its own Content-Type.
      {
        method: 'GET',
        path: '/download/:id',
        fetch: (_request, { params }) =>
          new Response(loadPdfBytes(params['id']), { headers: { 'Content-Type': 'application/pdf' } }),
      },

      // 2. The `/connect-env` pattern: validate a user-entered secret against a
      //    backend WITHOUT finalizing an OAuth exchange. The body is cut at http.bodyLimit.
      {
        method: 'POST',
        path: '/connect-env',
        fetch: async (request) => {
          const { secret } = (await request.json()) as { secret?: string };
          if (!secret || !(await isValidSecret(secret))) {
            return Response.json({ ok: false, error: 'invalid secret' }, { status: 400 });
          }
          return Response.json({ ok: true, connected: true });
        },
      },

      // 3. Auth-gated webhook. With auth: true the request runs the MCP
      //    session:verify flow first; the verified authorization is context.authSession.
      //    An anonymous caller gets 401 unless the route sets allowAnonymous.
      {
        method: 'POST',
        path: '/webhooks/billing',
        auth: true,
        fetch: (_request, { authSession }) =>
          Response.json({ accepted: true, user: authSession?.user?.sub }, { status: 202 }),
      },
    ],
  },
})
class Server {}

declare function loadPdfBytes(id: string): Uint8Array;
declare function isValidSecret(secret: string): Promise<boolean>;
```

## What This Demonstrates

- Registering custom HTTP endpoints with `http.routes` — no tool/resource/prompt needed
- A POST endpoint that validates a user-entered secret server-side (the `/connect-env` pattern)
- Web-standard `fetch` routes, the default style in 2.0, with their own Content-Type for binary delivery
- Gating a route behind the MCP `session:verify` flow with `auth: true`
- Avoiding reserved paths (`/sse`, `/message`, `/oauth/*`, `/.well-known/*`, `/health`, `/metrics`)

## Gotchas

- Reserved paths fail-fast at startup: the resolved MCP entry path and its `/sse`, `/message` and `/server-card` siblings, anything under `/oauth/*` and `/.well-known/*`, `/health` + `/metrics`, and the health probe paths (`/healthz`, `/readyz`, or the configured `health.healthzPath` / `health.readyzPath`) while health is enabled.
- `createFetchHandler()` (Workers, Deno, Bun) serves the same routes behind the same `ipFilter` and `session:verify` checks; there a route path takes literal and `:param` segments only.
- For large payloads, prefer a custom GET route + a `resource_link` over a `@Resource` — a resource rides the JSON-RPC channel and is not out-of-band.
- A `fetch` route runs the same on the built-in host, the Express host (`hostFactory: expressHost()`) and `createFetchHandler()`. A `handler: (req, res)` route still works, but on the built-in host an Express-only member such as `res.type()` throws.

## Related

- See `configure-http` for the full HTTP configuration reference
- See `configure-auth-modes` for how `auth: true` behaves under each auth mode
