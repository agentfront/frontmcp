---
name: mount-in-web-frameworks
description: Mount a FrontMCP server on a route of a Next.js, Hono, Nuxt or SvelteKit app with the web-standard fetch handler
---

# Mount FrontMCP in Next.js, Hono, Nuxt or SvelteKit

`FrontMcpInstance.createFetchHandler(config)` serves a FrontMCP server as `(request: Request) => Promise<Response>`. Every framework below hands its route handlers a web `Request` and sends back the `Response` they return, so mounting FrontMCP is one route file (two with auth) and no adapter package. The handler serves the MCP endpoint (Streamable HTTP and 2026-07-28 stateless requests), the server's `http.routes` written with `fetch`, and the auth discovery endpoints.

The sample apps in `apps/e2e/demo-e2e-web-frameworks` mount the same server in all four frameworks, and their e2e tests call `initialize`, `tools/call` (both protocol revisions), a public and an authenticated `fetch` route, and the resource metadata through each framework's route files.

## When to Use This Skill

### Must Use

- Serving MCP from a route of an existing Next.js (App Router), Hono, Nuxt or SvelteKit app
- Serving FrontMCP `http.routes` beside the MCP endpoint from such an app

### Recommended

- Any other framework whose route handler takes a web `Request` and returns a `Response` (the same two steps apply)

### Skip When

- FrontMCP is the whole service: deploy it on its own with `deploy-to-node`, `deploy-to-vercel`, `deploy-to-lambda` or `deploy-to-cloudflare`
- Clients need a protocol session (see [Sessions](#sessions)): run the Node host (`deploy-to-node`)
- NestJS: it has its own integration

> **Decision:** Use this reference when FrontMCP lives inside a web framework's app; use a `deploy-to-*` reference when it is deployed on its own.

## Prerequisites

- `@frontmcp/sdk` installed in the app
- Next.js 15 or later, Hono 4 or 5, Nuxt 3 or 4 (Nitro 2, h3 1.x), Nitro 3 (h3 2.x) or SvelteKit 2 or later. The recipes were checked against Next.js 16.4, Hono 5.0, Nuxt 4.7 (h3 1.15), h3 2.1 and SvelteKit 3.4

## Step 1: The server module

Build the handler once, on the first request, and share it between the route files. Do **not** decorate a class with `@FrontMcp` here: outside a serverless build the decorator starts its own listening server.

```typescript
// lib/mcp.ts (Next.js), src/lib/server/mcp.ts (SvelteKit), server/utils/mcp.ts (Nuxt)
import {
  app,
  FrontMcpInstance,
  tool,
  z,
  type FetchHandlerCtx,
  type HttpRouteConfig,
  type WebFetchHandler,
} from '@frontmcp/sdk';

const addTool = tool({
  name: 'add',
  description: 'Add two numbers',
  inputSchema: { a: z.number(), b: z.number() },
  outputSchema: { sum: z.number() },
})(({ a, b }) => ({ sum: a + b }));

const routes: HttpRouteConfig[] = [
  { method: 'GET', path: '/mcp/status', fetch: () => Response.json({ status: 'ok' }) },
  {
    method: 'GET',
    path: '/mcp/me',
    auth: true,
    fetch: (_request, { authSession }) => Response.json({ sub: authSession?.user.sub }),
  },
];

let fetchHandler: Promise<WebFetchHandler> | undefined;

export async function handleMcpRequest(request: Request, ctx?: FetchHandlerCtx): Promise<Response> {
  fetchHandler ??= FrontMcpInstance.createFetchHandler({
    info: { name: 'my-app-mcp', version: '1.0.0' },
    apps: [app({ name: 'Calculator', tools: [addTool] })],
    http: { entryPath: '/mcp', routes },
    auth: {
      mode: 'transparent',
      provider: process.env.IDP_PROVIDER_URL!,
      expectedAudience: process.env.IDP_EXPECTED_AUDIENCE,
    },
  }).catch((error: unknown) => {
    fetchHandler = undefined;
    throw error;
  });
  const handle = await fetchHandler;
  return handle(request, ctx);
}
```

Building on the first request keeps `next build` and `vite build` from starting the server when they load the route module, and reads `process.env` when the request arrives. A failed build is dropped, so the next request tries again.

### Paths

The framework passes the request with its full URL, so the handler matches the path the client called. Mount the route at a prefix and make the config agree with it:

| Served at                | Config                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| MCP endpoint `/mcp`      | `http.entryPath: '/mcp'`, the same path as the mounted prefix                                            |
| `fetch` routes           | `http.routes[].path` is the full path, under the prefix: `/mcp/status`, `/mcp/files/:id`                 |
| Resource metadata (auth) | `/.well-known/oauth-protected-resource/mcp`: mount a second route there (below)                          |
| Health probes            | `/healthz`, `/readyz` by default; set `health.healthzPath` / `readyzPath` under the prefix to reach them |

Route paths under the prefix must not take `/mcp/sse`, `/mcp/message` or `/mcp/server-card`, which FrontMCP reserves. The handler builds the `resource` and `resource_metadata` URLs from the request's URL; set `FRONTMCP_PUBLIC_URL` when the app is reached under another origin than the one in `request.url`.

## Step 2: The route files

### Next.js (App Router route handler)

`app/mcp/[[...path]]/route.ts`: the optional catch-all matches `/mcp` and everything under it.

```typescript
import { handleMcpRequest } from '@/lib/mcp';

export const GET = (request: Request) => handleMcpRequest(request);
export const POST = GET;
export const DELETE = GET;
export const OPTIONS = GET;
```

`app/.well-known/oauth-protected-resource/mcp/route.ts` (with auth):

```typescript
export { GET, OPTIONS } from '../../../mcp/[[...path]]/route';
```

- Set `serverExternalPackages: ['@frontmcp/sdk']` in `next.config.ts`. Without it, `next build` bundles FrontMCP and stops on its optional packages you haven't installed (`Module not found: Can't resolve 'croner'`).
- Exporting `OPTIONS` lets FrontMCP answer CORS preflights from `http.cors`; without it Next.js answers `OPTIONS` itself with an `Allow` header only.
- Hand on only the `Request`: Next.js passes `{ params }` as a second argument, which is not a FrontMCP context.
- On Vercel, background tasks, jobs and workflows go on after the answer only with `waitUntil`: `import { waitUntil } from '@vercel/functions'` and `handleMcpRequest(request, { waitUntil })`. The function's `maxDuration` ends them.
- Keep the default `nodejs` runtime (`runtime = 'edge'` is deprecated in Next.js). `export const maxDuration = 60` raises the platform's limit on a long tool call.
- Folders starting with `_` are private in the App Router; `.well-known` is routed.
- With CodeCall, set `CodeCallPlugin.init({ vm: { runtime: 'interpreter' } })`: a Next.js build leaves the package of the default runtime out, and `codecall.execute` fails.

### Hono

```typescript
import { Hono } from 'hono';

import { handleMcpRequest } from './mcp';

export const app = new Hono();

app.all('/mcp/*', (c) => handleMcpRequest(c.req.raw));
app.all('/.well-known/oauth-protected-resource/mcp', (c) => handleMcpRequest(c.req.raw));
```

- `/mcp/*` also matches `/mcp`. `c.req.raw` is the web `Request` Hono wraps.
- Serve it with `serve(app)` from `@hono/node-server`, `export default app` on Bun or Workers, or call `app.request()` in tests.
- Do not use `app.mount()` (deprecated in Hono 4, removed in 5): it strips the mount path from the URL by default, so the path no longer matches `entryPath`.
- On Cloudflare Workers, pass the execution context so a streamed response outlives the `fetch` call: `handle(c.req.raw, c.executionCtx)` with the handler from `createFetchHandler()`. `c.executionCtx` throws on Node.

### Nuxt (Nitro server route)

```typescript
// server/utils/mcp-handler.ts
import { defineEventHandler, toWebRequest } from 'h3';

import { handleMcpRequest } from './mcp';

export const mcpEventHandler = defineEventHandler((event) => handleMcpRequest(toWebRequest(event)));
```

```typescript
// server/routes/mcp/index.ts, server/routes/mcp/[...].ts and
// server/routes/.well-known/oauth-protected-resource/mcp.ts
export { mcpEventHandler as default } from '../../utils/mcp-handler'; // adjust the depth per file
```

- Nitro turns `server/routes/mcp/[...].ts` into `/mcp/**`, which does **not** match `/mcp` itself, so `server/routes/mcp/index.ts` serves the endpoint.
- An h3 1.x handler may return a web `Response`; `toWebRequest(event)` gives FrontMCP the request with its full URL and body stream.
- Nitro scans `server/routes` including dot directories, so `.well-known` is routed.

### Nitro 3 (h3 2)

Nitro 3, and Nuxt on its Nitro 3 server, run h3 2, where the event carries the web `Request` itself:

```typescript
// server/utils/mcp-handler.ts
import { defineHandler } from 'h3';

import { handleMcpRequest } from './mcp';

export const mcpHandler = defineHandler((event) => handleMcpRequest(event.req));
```

- The route files are the three above, exporting `mcpHandler`; `nitro` exports the same `defineHandler`.
- h3 2 removes `toWebRequest()`: `event.req` is the request with its full URL and body stream.

### SvelteKit (`+server.ts`)

`src/routes/mcp/[...path]/+server.ts`: a rest parameter also matches zero segments, so this serves `/mcp` too.

```typescript
import { handleMcpRequest } from '$lib/server/mcp';

import type { RequestHandler } from './$types';

export const fallback: RequestHandler = ({ request }) => handleMcpRequest(request);
```

`src/routes/.well-known/oauth-protected-resource/mcp/+server.ts` (with auth):

```typescript
export { fallback } from '../../../mcp/[...path]/+server';
```

- `fallback` answers every method the file does not export; FrontMCP needs `GET`, `POST`, `DELETE` and `OPTIONS`.
- `GET` and `POST` requests that prefer `text/html` go to a `+page` in the same directory; keep the MCP directory free of pages.
- In `vite dev`, Vite adds its own CORS headers to `OPTIONS` responses; production serves only those from `http.cors`.

## Auth

The sample uses `transparent` mode: the app's identity provider issues the tokens, FrontMCP verifies them against its JWKS. An unauthenticated MCP call answers `401` with a `WWW-Authenticate` header naming `resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`, which is why that path gets its own route file. A `fetch` route with `auth: true` runs the same check and gets the verified caller as `authSession`; without a token it answers `401` as well.

`local` and `remote` modes make FrontMCP the authorization server too: it serves `/oauth/*` (authorize, token, register, callback) and more `/.well-known/*` documents (`oauth-authorization-server/mcp`, `jwks.json`) at the root, so mount the handler on catch-all routes for `/oauth` and `/.well-known` as well. See `configure-auth-modes` for the modes.

## Sessions

`createFetchHandler()` has no session store: it answers every request on its own, which is what a serverless function or an edge isolate can keep.

| Client                        | What it gets                                                                                                                                                                                                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol 2026-07-28           | The stateless protocol: every request carries its version and capabilities in `_meta`, no `initialize`, no session. Nothing to configure.                                                                                                                               |
| Protocol 2025-11-25 and older | Stateless Streamable HTTP: `initialize` answers with no `Mcp-Session-Id`, each later `POST` stands alone, `GET` (the notification stream) answers `405`. Nothing to configure: with no session there is no session id to encrypt, so no `MCP_SESSION_SECRET` is needed. |

A client that needs a protocol session (server notifications between requests, a resumable stream, a session-scoped state) cannot get one from a route handler. Run FrontMCP as its own Node service (`deploy-to-node`), with `redis` configured when it runs as more than one instance so a session reaches every instance, or use Durable Object sessions on Cloudflare (`deploy-to-cloudflare`).

## Calling the Handler from a Tool

A tool, a route or a hook may hand a `Request` to the handler, of its own server or of another one in the same process. It is a request like one from the network: its caller, session, headers, trace and bindings (the third argument, `env`) are those it was sent with, and nothing of the request it was sent from. The tool goes on in its own request, with its own `this.auth`, progress and client.

```typescript
const response = await handle(
  new Request('http://localhost/mcp/status', { headers: { authorization: `Bearer ${serviceToken}` } }),
);
```

- Send the credentials the request needs: without them it is anonymous. To call a tool of the same server for the same caller, use `this.callTool()`.
- It has no client address either, unless you send one: as the second argument, `handle(request, { remoteAddr: { hostname: this.context.metadata.clientIp } })`, or on Workers as its `cf-connecting-ip` header. Without one, a `throttle.ipFilter` with `defaultAction: 'deny'` answers `403`, and `partitionBy: 'ip'` counts the request by its signed-in caller, or with every other anonymous request that has no address.
- A Node `(req, res)` handler (`createHandler()`, `createRequestListener()`) is for requests that arrive over HTTP: send it one with `fetch()`. A tool may open a Node server with the listener of `createRequestListener()`: each request it answers is one of its own. Do not open one with the handler of `createHandler()`, nor call that handler as a function: the handlers of `http.routes` then run in the tool's request.
- In a browser build without `AsyncContext` a tool must not wait for the handler: requests run one at a time, so it would wait for its own turn (see `build-for-browser`).

## Limits

- **Streams on serverless:** a `POST` answers as an SSE stream when the client accepts `text/event-stream`, and the stream lasts as long as the call (progress, logging). The platform's maximum function duration ends it; raise it (Next.js `maxDuration`, Vercel or Netlify function settings) for long tool calls.
- **No standing stream:** there is no `GET` notification stream, so list-changed and resource-updated notifications reach a client only inside the response of its own request.
- **One server per instance:** each serverless instance builds its own server on its first request (a cold start), and in-memory state (cache, rate limits, task store) is per instance.
- **The body is FrontMCP's:** hand the request to FrontMCP before any middleware reads its body.
- **Peer address:** a route handler passes no client address, so `throttle.ipFilter` decides every request by its `defaultAction` (`deny` refuses them all); filter by address at the edge or proxy instead.

## Verification Checklist

- [ ] `http.entryPath` equals the mounted prefix, and every `http.routes[].path` starts with it
- [ ] `POST /mcp` with `initialize` answers `200`, and a 2026-07-28 `tools/call` answers with `resultType: "complete"`
- [ ] A `fetch` route answers through the framework
- [ ] With auth: `POST /mcp` without a token answers `401`, and the `resource_metadata` URL it names answers `200`

## Troubleshooting

| Problem                                                                    | Cause                                                                 | Solution                                                                |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `404 {"error":"Not Found","entryPaths":["/"]}`                             | `http.entryPath` is unset, so the handler serves MCP at `/`           | Set `http.entryPath` to the mounted prefix                              |
| `next build`: `Can't resolve 'croner'` or `'@modelcontextprotocol/client'` | Next.js bundles FrontMCP, optional packages included                  | Add `serverExternalPackages: ['@frontmcp/sdk']` to `next.config.ts`     |
| Nuxt answers `404` at `/mcp` only                                          | `[...].ts` becomes `/mcp/**`, which needs at least one more segment   | Add `server/routes/mcp/index.ts`                                        |
| Hono answers `404` under `app.mount('/mcp', …)`                            | `app.mount()` strips `/mcp` from the URL before FrontMCP sees it      | Use `app.all('/mcp/*', ...)` with `c.req.raw`                           |
| Client cannot discover auth after `401`                                    | `/.well-known/oauth-protected-resource/mcp` is not routed to FrontMCP | Add the second route file                                               |
| A second server starts, or `EADDRINUSE`                                    | A class decorated with `@FrontMcp` is imported by the app             | Pass the config to `createFetchHandler()` instead of decorating a class |
| Older client loses state between requests                                  | The fetch handler keeps no session                                    | See [Sessions](#sessions)                                               |

## Reference

- Sample apps and tests: `apps/e2e/demo-e2e-web-frameworks`
- Related: `configure-http` (`http.routes`, CORS), `configure-auth-modes`, `protocol-versions`, `deploy-to-node`, `deploy-to-cloudflare`
