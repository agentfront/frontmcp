---
name: configure-http
description: Configure HTTP server port, CORS policy, unix sockets, entry path prefix, request body limits, custom HTTP routes, and a user-content listener
---

# Configuring HTTP Options

Configure the HTTP server — port, CORS policy, unix sockets, entry path prefix, request body limits, and first-class custom HTTP routes.

## When to Use This Skill

### Must Use

- Changing the default HTTP port or binding to a specific network interface
- Enabling or restricting CORS for a frontend application that calls the MCP server
- Binding to a unix socket for local daemon or process-manager integrations
- Raising or tightening the request body limit (default `'4mb'`) for tools that
  accept base64-encoded blobs (PDFs, DOCXes, large HTML payloads)
- Adding a custom HTTP route (download endpoint, webhook, health-beyond-`/health`)
  on the same listener as the MCP endpoint via `http.routes`
- Serving user content (rendered HTML frames, uploads) from an origin of its own,
  apart from the MCP endpoint, via `http.userContent`

### Recommended

- Mounting the MCP server under a URL prefix behind a reverse proxy
- Setting a dynamic port from an environment variable for container deployments
- Fine-tuning CORS preflight caching for performance-sensitive frontends
- Tightening `bodyLimit` on public-facing deployments to bound per-request
  memory

### Skip When

- Using stdio transport only with no HTTP listener -- no HTTP options apply
- Only need rate limiting or IP filtering without changing HTTP binding -- use `configure-throttle`
- Need to configure TLS/HTTPS termination -- handle at the reverse proxy or load balancer level, not in FrontMCP

> **Decision:** Use this skill when you need to customize how the HTTP listener binds (port, socket, prefix, network interface) or how it handles CORS; skip if the defaults are sufficient — port 3000, bound to loopback, sending no CORS headers.

> **Changed in v1.7.0.** The server now binds `127.0.0.1` (was `0.0.0.0`) and omitting `cors` now sends no CORS headers (was `{ origin: true }`). Reaching the server from another host or another origin is an explicit opt-in — see [Network Binding](#network-binding) and [CORS Configuration](#cors-configuration).

## HttpOptionsInput

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  http: {
    port: 3000, // default: 3000
    entryPath: '', // default: '' (root)
    socketPath: undefined, // unix socket path (overrides port)
    cors: {
      // default: undefined — no CORS headers at all
      origin: ['https://myapp.com'],
      credentials: true,
      maxAge: 86400,
    },
    bodyLimit: '4mb', // default: '4mb' — body-parser-compatible string or bytes (number)
    urlencodedLimit: undefined, // default: falls back to bodyLimit
    headersTimeout: 60_000, // default: 60 s to receive a request's headers; 0 waits for ever
    requestTimeout: 300_000, // default: 300 s to receive a whole request; responses that stream are not cut
    maxConnections: undefined, // default: no limit; connections open at once, streams included
    maxPendingBodies: undefined, // default: no limit; requests whose body is still arriving
    routes: [
      // First-class custom HTTP routes (see "Custom HTTP Routes" below)
      {
        method: 'GET',
        path: '/download/:id',
        handler: (req, res) => {
          /* ... */
        },
      },
    ],
    forwardHeaders: ['x-acme-*'], // default: none — only x-frontmcp-* headers reach customHeaders
    landingPage: true, // default: false in 1.x — a browser opening the MCP URL gets a page with install snippets
    userContent: { port: 3001, root: './var/frames' }, // default: none — a second listener for static user content
  },
})
class Server {}
```

## Port Configuration

```typescript
// Default: port 3000
http: {
  port: 3000;
}

// Use environment variable
http: {
  port: Number(process.env.PORT) || 3000;
}

// Random port (useful for testing)
http: {
  port: 0;
}
```

## Network Binding

The server binds `127.0.0.1` unless told otherwise — a server that says nothing about security is
local-only. The effective address is resolved in this order, first match wins:

1. `http.security.bindAddress` — `'loopback'`, `'all'`, or a literal address
2. The `FRONTMCP_BIND_ADDRESS` environment variable — same three forms
3. Strict mode (`http.security.strict`) — `0.0.0.0` when distributed, `127.0.0.1` otherwise
4. A distributed build (`FRONTMCP_DEPLOYMENT_MODE=distributed`) — `0.0.0.0`
5. The default — `127.0.0.1`

```typescript
http: {
  security: {
    bindAddress: 'all',  // 0.0.0.0 — reachable from other hosts
  },
}
```

In a container, prefer the environment variable: a Dockerfile cannot reach into the server's
TypeScript config, and the env var needs no rebuild.

```dockerfile
ENV FRONTMCP_BIND_ADDRESS=all
EXPOSE 3000
```

A server on `127.0.0.1` also listens on `[::1]` at the same port (and one on `[::1]` on `127.0.0.1`), from 1.14: a
browser may try either address for `localhost`, so both answer as this server. When the machine has no IPv6 loopback
the server listens on `127.0.0.1` alone. When another process already holds `[::1]` at the port, startup warns and the
server answers only `http://127.0.0.1:<port>`: its `Host` and `Origin` checks then refuse `localhost` and `[::1]`.

## DNS Rebinding Protection

**On by default since v1.7.2** (BC-035, GHSA-mc9g-v2cp-vfff). The server validates `Host`,
`X-Forwarded-Host` and `Origin` before routing and before reading the body; a request naming a host
this server does not answer to gets `403`. This covers the MCP endpoint, the OAuth routes, the SSE
transport and any custom route.

Binding loopback does **not** protect against this: a DNS rebinding attack points an
attacker-controlled domain at `127.0.0.1`, so loopback is the destination. CORS does not either —
after the rebind the browser genuinely considers the request same-origin. Validating `Host` is the
server-side defence.

With no `allowedHosts` configured, the list is derived from what the process listens on: `localhost`,
`127.0.0.1` and `[::1]`, each with and without the bound port (only the loopback names it holds, see Network
Binding). Setting `allowedOrigins` alone keeps that
derived list (up to 1.12.2 it turned the `Host` check off). Matching is case-insensitive and
treats `host` and `host:80`/`host:443` as equal. A loopback listener is reachable only under those
names, so the derived list is exact and is enforced as-is; a routable bind enforces nothing derived
until you name the public host, and the bound NIC address then joins the list alongside it.

**A loopback bind checks `Origin` too.** A page on another site can POST to `127.0.0.1` without
any rebinding — the `Host` is then a loopback name, and only the page's `Origin` gives it away. So
with no `allowedOrigins` configured, a loopback server also derives the origins it accepts:
`http://` and `https://` on `localhost`, `127.0.0.1` and `[::1]` with the bound port, the issuer's
origin, and the origins your `cors.origin` list names. A request from any other origin gets the
same `403 {"error":"Forbidden","message":"Invalid Origin header"}` an explicit list gives. A request
with **no** `Origin` (CLI and agent clients) is still served. `cors: { origin: true }` (or `'*'`, or
an origin function) admits every origin, so no `Origin` is checked then. An explicit
`allowedOrigins` replaces the derived list. An explicit `allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`)
replaces the derived protection as a whole, `Origin` included, so set `allowedOrigins` next to it to
keep checking `Origin`. A routable bind derives no origins. On a loopback server, a page on another
origin also gets `403` for the server card, which otherwise answers any origin.

While `Origin` is checked, a page that posts a `<form>` to the server must not use
`Referrer-Policy: no-referrer` (as a header or a `<meta name="referrer">`): its form posts send
`Origin: null`, which no allowed list holds, and get `403 {"error":"Forbidden","message":"Invalid Origin header: null (…)"}`.
A page whose form posts to its own origin can use `same-origin`, as the built-in sign-in pages do; it
still sends no referrer to other sites. A form that posts to another origin (a page on
`app.example.com` posting to `api.example.com`, with `app.example.com` in `allowedOrigins`) gets
`Origin: null` under `same-origin` too, so serve that page with `strict-origin-when-cross-origin` (the
browsers' default), which sends the page's origin unless the post goes from `https` to `http`.

```typescript
// A browser app on another local port talks to a loopback server: name it in CORS.
http: {
  port: 3000,
  cors: { origin: ['http://localhost:5173'] },
}
```

**Deployments behind a proxy need one line of config.** A routable bind (`0.0.0.0`, `::`, a specific
NIC) is reached under a hostname the process cannot know, so a derived list is not enforced there —
FrontMCP logs a warning and leaves host checking off rather than 403-ing a proxied deployment on a
patch upgrade (the production security audit reports it as `DNS_REBINDING_NOT_ENFORCED`, and only says
`DNS_REBINDING_PROTECTED` once a list is actually checked). Name the public host to turn it on:

```typescript
http: {
  security: {
    dnsRebindingProtection: {
      allowedHosts: ['api.example.com', 'api.example.com:8443'],
      allowedOrigins: ['https://app.example.com'],
    },
  },
}
```

Or via the environment, which pairs with `FRONTMCP_BIND_ADDRESS` in a container:

```dockerfile
ENV FRONTMCP_BIND_ADDRESS=all
ENV FRONTMCP_ALLOWED_HOSTS=api.example.com,api.example.com:8443
```

A server bound to `socketPath` has no TCP host — the socket's filesystem permissions are the
boundary and clients send an arbitrary placeholder `Host` — so the _derived_ allow-list is skipped
there and needs no configuration. A rebound browser cannot reach a unix socket at all. An
**explicit** `allowedHosts` / `allowedOrigins` still applies to a socket server, and because the
client's `Host` is a placeholder it will reject every request — leave it unset.

Behind `FRONTMCP_TRUST_PROXY`, the server's address (the OAuth issuer, discovery URLs, the token audience) is read from `X-Forwarded-Proto` and `X-Forwarded-Host`. `X-Forwarded-Proto` counts only when it is `http` or `https`, and `X-Forwarded-Host` only when it holds no `/`, `?`, `#`, `@`, `\` or space. Any other value is ignored, and the request's own scheme and `Host` are used (since 1.15.9).

Behind your own HTTP server (`createRequestListener()`, `createHandler()`, `FrontMcpModule` of
`@frontmcp/nestjs`) names are checked only with `allowedHosts` or `embedded: true`, which answers the
loopback names and the host of `FRONTMCP_PUBLIC_URL` while that server listens on a loopback address.

To turn it off entirely: `dnsRebindingProtection: { enabled: false }`. It wins over any `allowedHosts` /
`allowedOrigins` (and `FRONTMCP_ALLOWED_HOSTS`): no header is checked while it is set, so remove it to
turn protection back on.

A request with **no** `Origin` header is allowed through — non-browser clients never send one, and a
browser sends one on every cross-site `POST`. Rejecting the absent case breaks every CLI client and adds nothing.

**The fetch handler as a local server.** `createFetchHandler()` (Deno, Bun, `wrangler dev`) cannot know the
names a deployment is reached under, so with no list configured it checks nothing for a request from the
network. A request whose peer the platform reports as a loopback address is a local server's, and is served
under `localhost`, `127.0.0.1` and `[::1]` only, with the `Origin` check a loopback bind derives, as the Express
host does (since 1.14; up to 1.13 it checked nothing there). A local reverse proxy in front of it sets
`allowedHosts` to the names it serves, or `enabled: false`. A configured `allowedHosts` is checked against the
host of the request URL, which the server serves under, and against the `Host` header when it names another
(up to 1.13 the `Host` header only).

### JSON Content Type

A `POST` to the MCP endpoint (and to `/message` of legacy SSE) carries its message as `application/json`
(parameters such as `charset` allowed). Any other `Content-Type`, or none, is answered `415` before anything
runs, on the Express host and the fetch handler, on every protocol revision:

```json
{
  "jsonrpc": "2.0",
  "id": null,
  "error": { "code": -32000, "message": "Unsupported Media Type: Content-Type must be application/json" }
}
```

A web page can send a form or `text/plain` without asking the server first, never `application/json`, so a
page on another site cannot run a tool this way. Since 1.14; up to 1.13 the 2026-07-28 path served a call
whatever its type, and the Express host read an HTML form into the same message. Routes beside the MCP
endpoint (`http.routes`, the OAuth routes) still take forms.

## CORS Configuration

### No CORS Headers (Default)

When `cors` is not specified, the server sends **no CORS headers** (except on the public server card,
`<entryPath>/server-card`, which answers any origin). On a loopback bind, the derived
`Origin` check ([DNS Rebinding Protection](#dns-rebinding-protection)) refuses a request from another
site with `403`. Otherwise a cross-origin request reaches the server and is served normally — the
browser simply refuses to let the calling page read the response. Non-browser clients are
unaffected: CORS is a browser rule, **not server-side access control**. If you need to keep callers
out, use authentication.

`cors: {}` and `cors: { origin: false }` behave identically to omitting the option — the middleware
is installed only when `origin` is set to something other than `false`.

```typescript
// No CORS headers (default behavior)
http: {
}
```

### Allow Any Origin

The pre-v1.7.0 default. Reflects whatever `Origin` the request carries, so any page a user visits
can read this server's responses — never use it in production.

```typescript
http: {
  cors: {
    origin: true,
  },
}
```

### Restrict to Specific Origins

```typescript
http: {
  cors: {
    origin: ['https://myapp.com', 'https://staging.myapp.com'],
    credentials: true,
    maxAge: 86400,  // Cache preflight for 24 hours
  },
}
```

### Disable CORS Entirely

```typescript
http: {
  cors: false,  // No CORS headers at all
}
```

### Dynamic Origin

The `origin` callback uses Node-style `(origin, callback)` signature so origin checks
can be async (e.g., look up the allowlist from a database):

```typescript
http: {
  cors: {
    origin: (origin, callback) => {
      // origin is `string | undefined` (undefined for same-origin / non-browser requests)
      const allowed = !!origin && origin.endsWith('.myapp.com');
      callback(null, allowed);
    },
    credentials: true,
  },
}
```

### CORS Fields

| Field         | Type                                        | Default | Description                                                                        |
| ------------- | ------------------------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `origin`      | `boolean \| string \| string[] \| function` | none    | Allowed origins. No default — omitting it (or `false`) installs no CORS middleware |
| `credentials` | `boolean`                                   | `false` | Allow cookies/auth headers                                                         |
| `maxAge`      | `number`                                    | —       | Preflight cache duration (seconds)                                                 |

## Request Body Limits

FrontMCP's Express host applies a default body limit of `'4mb'` to both
`express.json()` and `express.urlencoded()`. This lifts body-parser's silent
100KB default, which previously rejected base64-encoded blobs (PDFs, DOCXes,
large HTML inputs) with HTTP 413 before they reached MCP tool handlers
(issue #410).

```typescript
http: {
  bodyLimit: '500kb',       // tighten for public-facing deployments
  urlencodedLimit: '100kb', // optional — falls back to bodyLimit when omitted
}
```

| Option            | Type               | Default                   | Notes                                                                                    |
| ----------------- | ------------------ | ------------------------- | ---------------------------------------------------------------------------------------- |
| `bodyLimit`       | `number \| string` | `'4mb'`                   | Bytes (number) or body-parser string (`'4mb'`, `'500kb'`, `'2gb'`, …).                   |
| `urlencodedLimit` | `number \| string` | falls back to `bodyLimit` | Independent override for `application/x-www-form-urlencoded` bodies (Express host only). |

The fetch handler used on Cloudflare Workers, Vercel Edge and Deno enforces `bodyLimit` too: it answers 413 for an oversized `Content-Length` without reading the body and stops reading a chunked body at the limit.

Requests exceeding the configured limit receive a structured JSON-RPC 413
response — never an Express HTML error page:

```json
{
  "jsonrpc": "2.0",
  "id": null,
  "error": {
    "code": -32600,
    "message": "Payload Too Large",
    "data": { "limit": 102400, "length": 204800 }
  }
}
```

Any other body the listener cannot read is answered the same way, with its
status and no stack trace, whatever `NODE_ENV` says: a body that is not JSON
gets `400` with code `-32700` (`Parse error`), an unknown charset or content
encoding `415`, a form with more than 1000 fields `413`, each with code
`-32600`. Up to 1.13 these got Express's HTML error page, which outside
production carried the stack.

> **Security trade-off.** Body-parser buffers the full request body in memory
> before parsing, so raising `bodyLimit` scales per-request memory with
> concurrency. Deployments exposed to untrusted networks should set an
> explicit lower bound sized for the largest legitimate payload. The
> 100KB → 4MB default change is a liberalization (every request that
> succeeded before still succeeds), but the implicit DoS guard is gone
> unless you set the option yourself.

A custom `hostFactory` gets `bodyLimit` and `urlencodedLimit` in its second argument and must apply them itself; see
[Custom HTTP Host](#custom-http-host-hostfactory).

## Request Timeouts

The Express host waits a bounded time for each request to arrive, as a plain
Node server does, and then answers `408 Request Timeout` and closes the
connection. The bound covers receiving the request, not the response: an SSE or
Streamable HTTP stream stays open as long as it needs.

```typescript
http: {
  headersTimeout: 30_000, // the headers of a request
  requestTimeout: 900_000, // a whole request, for a route that receives slow, large uploads
}
```

| Option             | Type     | Default  | Notes                                                               |
| ------------------ | -------- | -------- | ------------------------------------------------------------------- |
| `headersTimeout`   | `number` | `60000`  | Milliseconds to receive the request's headers; `0` turns it off     |
| `requestTimeout`   | `number` | `300000` | Milliseconds to receive headers and body; `0` turns it off          |
| `maxConnections`   | `number` | no limit | Connections open at once; one more is closed. A stream holds one    |
| `maxPendingBodies` | `number` | no limit | Bodies still arriving at once; one more answers the oldest with 503 |

A body is read before the caller is signed in, so set `maxPendingBodies` on a
public server: `maxPendingBodies` times `bodyLimit` is the most memory these
bodies hold. A production server that other machines can reach logs a warning
at startup while neither limit is set.

Up to 1.13 both were `0`: the listener waited for ever. Like the body limits,
they apply to the built-in `ExpressHostAdapter` only.

A custom host extends `HostServerAdapter` (exported from `@frontmcp/sdk`) and
implements `registerMiddleware`, `registerRoute`, `prepare`, `getHandler` and
`start` (`stop` is optional). Up to 1.9.4 it also had to implement
`enhancedHandler()`, which nothing called; that method is gone from the
contract.

## Custom HTTP Routes

`http.routes` mounts first-class custom HTTP handlers on the **same listener**
as the MCP JSON-RPC endpoint. Use them for byte delivery (file/stream/binary
downloads), webhooks, health probes beyond `/health`, or any non-JSON-RPC
surface — the MCP channel cannot serve those.

```typescript
http: {
  routes: [
    // Public route (default) — no auth. Takes a web Request, returns a Response.
    {
      method: 'GET',
      path: '/download/:id',
      fetch: async (request, { params }) =>
        new Response(await loadPdfBytes(params.id), { headers: { 'Content-Type': 'application/pdf' } }),
    },
    // Auth-gated route — runs the MCP `session:verify` flow first.
    {
      method: 'POST',
      path: '/webhooks/billing',
      auth: true,
      fetch: (request, { authSession }) => Response.json({ accepted: true, user: authSession?.user?.sub }, { status: 202 }),
    },
  ],
}
```

| Field            | Type                    | Default          | Description                                                              |
| ---------------- | ----------------------- | ---------------- | ------------------------------------------------------------------------ |
| `method`         | `HttpMethod`            | —                | `'GET' \| 'POST' \| 'PUT' \| 'PATCH' \| 'DELETE' \| 'OPTIONS' \| 'HEAD'` |
| `path`           | `string`                | —                | Express-style path (`/files/:id`); must not collide with reserved paths  |
| `fetch`          | `HttpFetchRouteHandler` | —                | `(request, { params, authSession }) => Response \| Promise<Response>`    |
| `handler`        | `ServerRequestHandler`  | —                | The older style, instead of `fetch`: `(req, res, next) => void`          |
| `auth`           | `boolean`               | `false` (public) | When `true`, gate behind the MCP `session:verify` flow                   |
| `allowAnonymous` | `boolean`               | `false`          | With `auth: true`, also run for a caller the auth admits as anonymous    |

### Web-standard routes (`fetch`)

A `fetch` route takes a web `Request` and returns a `Response`, and runs the
same on the built-in `node:http` host, the Express host, `createFetchHandler()`
(Workers, Vercel Edge, Deno, Bun) and the serverless builds. The `Request` has
the absolute URL, the headers and the body; the body streams in and is cut at
`http.bodyLimit` (reading past it answers `413`), and the `Response` body
streams out. Path parameters and, with `auth: true`, the verified authorization
come in the second argument. A server whose routes are all `fetch` routes runs
on the built-in host without loading Express.

A route can return the `Response` of `fetch()` as it is: on the Node hosts, a body that `fetch()` decoded (gzip, deflate, br, and zstd on the Node versions whose `fetch()` decodes it) goes out without its `Content-Encoding` and `Content-Length`, while a `Response` the route builds keeps the headers it sets.

### Handler signature (the older style)

A `handler` route uses the `(req, res, next)` signature; prefer `fetch`. Respond
with `res.status(...).json(...)` / `res.send(...)`, or call `next()` to fall
through. `req` and `res` are exported as `ServerRequest` / `ServerResponse`
from `@frontmcp/sdk`, and `ServerRequestHandler` types the handler directly.

Routes share the configured **CORS policy, body limits, and security
middleware** with the MCP endpoint — they ride the same Express app.

A handler that throws or returns a rejected promise is answered `500 Internal
Server Error` (an SDK public error, such as `InvalidInputError`, with its own
status and message), with nothing of the error in the body, and the error is
logged; on Express 4 and 5 alike. A request whose `Mcp-Session-Id` header is
not a valid session id gets `400` before the handler runs, as the MCP endpoint
answers it. The same holds for channel webhooks and widget pages.

Besides the parsed `req.body`, a handler gets `req.bodyBytes`: the bytes of a
JSON or form body as received (a `Uint8Array`), for a digest or a signature
over the exact body. A re-serialized `JSON.stringify(req.body)` can differ
from what the client sent.

`createFetchHandler()` (Cloudflare Workers, Deno, Bun) serves the same routes
with the same handler, behind the same `throttle.ipFilter` check and, for
`auth: true`, the same `session:verify` flow. There the handler gets the
normalized request (`method`, `path`, `params`, `query`, `headers`, the parsed
JSON `body`, and `bodyBytes`, every body's bytes as received) and a response with `status`, `json`, `send`, `setHeader`, `write`,
`end` and `redirect`, returned once its head is written and streamed as it is
written (a handler that fails after that errors the body, and the error is
logged); route paths take literal and `:param` segments (compared
case-sensitively), not other Express path syntax.
Up to 1.9.4 `createFetchHandler()` logged each route as registered and
answered 404.

A route that needs DI or `authorities` is an `@HttpRoute` class instead:
`@HttpRoute({ auth: 'bearer', authorities })` runs the same `session:verify`
check as `auth: true`, gives `handle()` the caller as `this.auth`, and checks
the route's `authorities` as a tool's are checked (`create-http-route`).

### `auth` opt-in

Routes are **public by default**. Set `auth: true` to run the request through
the exact same `session:verify` flow the MCP endpoint uses:

- **Unauthorized** → short-circuits with `401` + a `WWW-Authenticate` header.
- **Forbidden** (valid token, insufficient scope) → `403` + `WWW-Authenticate`.
- **Authorized** → the verified authorization is attached to `req.authSession`
  before your handler runs: `user` holds the token's claims (`auth_time`, `azp`
  and `client_id` typed among them) and, since 1.14, `principal` tells a person
  from a machine (`req.authSession.principal.kind`; see `configure-auth-modes`).

A caller the auth admits without signing in (public mode, transparent with
`allowAnonymous`, local or remote with `allowDefaultPublic` and its anonymous
tokens) gets the `401` too, with the endpoint's challenge: the handler runs for
a signed-in caller only. Set `allowAnonymous: true` on a route that serves
anonymous callers as well; `req.authSession.user.sub` is then an `anon:`
subject. Up to 1.13.2 an `auth: true` route ran its handler for them.

### Reserved-path guard

Custom paths that collide with FrontMCP's own surfaces are **rejected at
startup** (fail-fast) — they would otherwise shadow or be shadowed by the MCP
endpoint. Reserved:

- the resolved MCP entry path (and its `/sse`, `/message` and `/server-card` siblings) —
  split-by-app scope bases are included (e.g. `/mcp/billing`),
- anything under `/oauth/*` and `/.well-known/*`. FrontMCP serves its discovery documents
  there: OAuth metadata, and with `@FrontMcp({ registry })` the MCP Registry domain proof
  (`/.well-known/mcp-registry-auth`) and the AI Catalog (`/.well-known/ai-catalog.json`), always
  at the root of the host whatever `entryPath` is,
- `/health` and `/metrics`,
- the health probe paths, `/healthz` and `/readyz` (or `health.healthzPath` /
  `health.readyzPath`), while health is enabled. Up to 1.9.4 a route there
  silently replaced the probe on the Express host.

```typescript
// ❌ Throws at startup: collides with the MCP entry path when entryPath: '/mcp'
http: { entryPath: '/mcp', routes: [{ method: 'POST', path: '/mcp', handler }] }
```

### Content-Type gotcha

The built-in `ExpressHostAdapter` defaults **every** response to
`application/json; charset=utf-8`. HTML, binary, and streaming handlers MUST
set their own content type **before** sending the body:

```typescript
{
  method: 'GET',
  path: '/report',
  handler: (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8'); // or res.type('html')
    res.status(200).send('<!doctype html><h1>Report</h1>');
  },
}
```

### Large payloads: prefer a custom route over `@Resource`

> **Decision:** When a tool needs to hand the client a **large** payload, return
> a [`resource_link`](https://frontmcp.dev/reference/sdk/resource)
> that points at a custom `http.routes` **GET** handler, and serve the bytes
> from that handler (it supports stream/binary delivery). A `@Resource` rides
> the MCP JSON-RPC channel and is **not** out-of-band — large reads block the
> protocol stream and inflate token usage. The custom route delivers bytes on a
> separate HTTP request the client fetches directly.

### Pages for people: `@HttpRoute` and `http.auth.people`

For pages, JSON APIs or live SSE views that need the app's providers, write `@HttpRoute` classes and list them in
`@App({ routes })` (see `create-http-route` in `frontmcp-development`). They run through the hookable `http:route`
flow: the IP filter, a same-origin check on `POST`/`PUT`/`PATCH`/`DELETE`, and people auth:

```typescript
http: {
  port: 3000,
  // A token printed once at startup (while stderr is a terminal) buys one-time sign-in codes; a code posted
  // from the server's own page buys an HttpOnly, SameSite=Strict cookie. Routes then need a signed-in person
  // unless their `auth` is 'public'.
  auth: { people: 'loopback-token' },
  // or: auth: { people: { mode: 'loopback-token', codeTtlMs: 30_000, sessionTtlMs: 3_600_000, cookiePath: '/app' } },
}
```

The sign-in routes are `POST /_frontmcp/people/code` (with `Authorization: Bearer <token>`),
`GET`/`POST /_frontmcp/people/login`, and `POST /_frontmcp/people/logout`, which signs the person out (under the
`cookiePath` when one is set, such as `/app/_frontmcp/people/logout`, so the browser sends it the cookie). An invalid
`http.auth.people` fails startup with `InvalidPeopleAuthOptionsError`.
The token is printed only while stderr is a terminal (`startupToken: 'stderr'` prints it anyway, `'off'` never); tools
make codes with `this.get(LoopbackTokenAuth).createCode()` either way.
Sessions are kept in the server's `redis` (under its `keyPrefix`), else its `sqlite`, else a Redis or SQLite
`auth.tokenStorage`, so a restart signs no one out; without any of them (or with `store: false`) they live in memory,
and startup warns unless `store: false` is set.
With `elicitation.persistent` on too, the question inbox joins them: `GET /_frontmcp/inbox`, `GET /_frontmcp/questions`
(and `/events`), `POST /_frontmcp/questions/:id/answer`, `auth: 'subject'` routes that only a session from a subject's
code opens (see `configure-elicitation`).

## Forwarded Request Headers

A tool reads the request's custom headers from `this.context.metadata.customHeaders`. By default only `x-frontmcp-*` headers are kept there. `http.forwardHeaders` keeps more: header names or globs (`*` any characters, `?` one), matched without regard to case. Names are stored lower-cased; a header name over 256 characters is never kept.

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  http: { forwardHeaders: ['x-acme-*', 'x-request-source'] },
})
class Server {}

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { tenant: this.context.metadata.customHeaders['x-acme-tenant'] ?? null };
  }
}
```

- `authorization`, `cookie`, `set-cookie`, `proxy-*`, hop-by-hop headers (`connection`, `keep-alive`, `te`, `trailer`, `transfer-encoding`, `upgrade`), `content-length` (an outbound request's body has its own) and the client-address headers (`host`, `forwarded`, `x-forwarded-*`, `x-real-ip`, which a client could forge for an upstream that trusts this server) are never kept. A name or glob that matches one (`'authorization'`, `'proxy-*'`, `'x-forwarded-port'`, `'content-*'`, `'x-*'`, `'*'`) stops `@FrontMcp` at startup with `InvalidDecoratorMetadataError` (`@FrontMcp invalid metadata for "http"`), naming the header. Read the caller's identity from `this.auth` instead.
- An in-process call keeps the same headers from `DirectCallOptions.metadata.customHeaders`: a `FrontMcpInstance.createDirect()` server built from the same config, and `create({ http: { forwardHeaders } })`, whose `http` takes only `forwardHeaders`. Both never listen, so they ignore the rest of `http`.
- The debug request log still redacts credential-looking headers (`x-acme-api-key`, `x-acme-token`).
- `this.fetch()` sends the kept headers upstream only to the origins `fetch.forwardCustomHeadersTo` lists; other origins get none of them.

## Landing Page

`http.landingPage: true` answers a browser that opens the MCP URL (a `GET` on the MCP path whose `Accept` names
`text/html` and not `text/event-stream`) with a small HTML page instead of an error. It shows the server's name, version
and `registry.description`, the tools an anonymous caller may list (the same `tools/list` an anonymous MCP client gets,
with `publicAccess` and `authorities` applied), and how to add the server to Claude Code, Cursor, VS Code and ChatGPT.
A server with auth says that signing in happens in the client. MCP clients' requests are answered as before, on the
built-in host, the Express host and `createFetchHandler()`.

```typescript
http: {
  landingPage: true,
  // or build your own page; a string gets a no-scripts policy, a Response is sent as it is
  // landingPage: { render: (info) => `<h1>${escapeHtml(info.name)}</h1>` }, // escapeHtml from @frontmcp/utils
}
```

The built-in page runs no scripts: it is sent with `Content-Security-Policy: default-src 'none'` and a hash for its
style sheet, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`. Escape what `render` takes from `info`.
Off by default in 1.x; on by default in 2.0.

## Entry Path Prefix

Mount the MCP server under a URL prefix:

```typescript
http: {
  entryPath: '/api/mcp',
}
// Server endpoints become: /api/mcp/sse, /api/mcp/, etc.
```

Useful when running behind a reverse proxy or alongside other services.

## Unix Socket Mode

Bind to a unix socket instead of a TCP port for local-only access:

```typescript
http: {
  socketPath: '/tmp/my-mcp-server.sock',
}
```

- Mutually exclusive with `port` — if `socketPath` is set, `port` is ignored
- Use for local daemons, CLI tools, and process manager integrations
- Combine with `sqlite` for fully local deployments

The socket file is the only boundary a socket server has, so startup is strict about it (POSIX;
Windows named pipes are not checked):

- The socket is created **owner-only (`0600`)** — the umask is tightened around `listen`, so it is
  never reachable by others, even briefly. Only the user running the server can connect; the group
  can no longer connect (it was `0660`). If the mode cannot be set, startup fails with
  `SocketPermissionError`. Where the umask cannot be set (a worker thread, or a cluster worker,
  whose socket the primary binds), the socket's directory must be owner-only (`0700`) instead, or
  startup fails with `SocketPermissionError` before binding.
- The directory, and every directory above it (along the path as given and along the path its
  symlinks lead to), must belong to you (or root), and must not be writable by the group or others
  unless it has the sticky bit (as `/tmp` does): otherwise another user could rename it and put
  their own socket at the path. The sticky bit does not bind a directory's owner, so a sticky
  directory another user owns is refused too. Otherwise startup fails with
  `UnsafeSocketDirectoryError`, which names the directory and its mode. `frontmcp socket` and
  `frontmcp start --socket` create `~/.frontmcp/sockets` as `0700` and take group and other write
  away from `~/.frontmcp`. Prefer it (or another directory only you can write to) over `/tmp`:
  while your server is down, another user can create a socket at a predictable `/tmp` path and your
  clients connect to theirs.
- A socket a crashed server left behind is removed and replaced. A live socket (a server answers on
  it) fails with `SocketInUseError` and that server keeps serving. A path that is not a socket, or a
  socket another user owns, fails with `SocketPathConflictError` and is left in place.

## User-Content Listener

Content your users or tools produce (rendered HTML frames, uploaded images) should not run on the origin of the MCP
endpoint and its API routes. `http.userContent` opens a second listener that serves static files from a directory, on
a port (or Unix socket) of its own, with its own Host check and headers. It never answers the MCP endpoint, the
`/oauth/*`, `/.well-known/*`, `/health` or `/metrics` routes or any `http.routes` route: everything but a file under
`root` is a `404`. The MCP listener does not serve the files either.

Another port is another origin, but browsers keep cookies per host, not per port: a page on `localhost:3001` reads the
cookies of `localhost:3000` that are not HttpOnly and sets new ones for it, and its requests to it count as same-site.
So every response carries `Content-Security-Policy: sandbox allow-scripts` by default (since 1.14), which gives each
file an opaque origin: its scripts run, but it cannot read or set cookies, use `localStorage`, or send same-site
requests. In production, serve user content from a registrable domain of its own (`example-usercontent.com` beside
`example.com`), not from another port or a subdomain of the MCP host.

```typescript
http: {
  port: 3000,
  userContent: {
    port: 3001,
    root: './var/frames',
    allowedHosts: ['content.example.com'],
    headers: { 'Cross-Origin-Resource-Policy': 'cross-origin' },
    csp: { directives: { 'default-src': "'none'", 'img-src': ["'self'", 'data:'], sandbox: 'allow-scripts' } },
  },
}
```

| Field          | Type                                                                                   | Default                           | Notes                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `port`         | `number`                                                                               | —                                 | Required unless `socketPath` is set. Binds the MCP listener's address; must differ from its port        |
| `socketPath`   | `string`                                                                               | —                                 | A Unix socket, created owner-only like the MCP one. `port` is then ignored and Host is not checked      |
| `root`         | `string`                                                                               | — (required)                      | The directory served. Relative paths resolve against the working directory; it must exist at startup    |
| `allowedHosts` | `string[]`                                                                             | derived on a loopback bind        | Allowed `Host` values. Unset on a routable bind: no Host check, and a startup warning names this option |
| `headers`      | `Record<string, string>`                                                               | `X-Content-Type-Options: nosniff` | Sent on every response; a header named here replaces the default                                        |
| `csp`          | `{ directives: Record<string, string \| string[]>; reportUri?; reportOnly? } \| false` | `sandbox allow-scripts`           | `Content-Security-Policy` (or `-Report-Only`) on every response; `false` sends none                     |

- Files only: a path that leaves `root` (`..`, encoded or not), a symlink under `root` that points outside it (for a
  file or a directory's `index.html`; from 1.13.2), a dotfile, and a directory without `index.html` get `404`; a
  symlink that stays under `root` is served, and a directory is never listed. The content type comes from the file's extension
  (`application/octet-stream` when unknown). Only `GET` and `HEAD` are served.
- None of the MCP listener's headers apply (`securityHeaders`, `cors`, the `FRONTMCP_*` header env vars,
  `FRONTMCP_ALLOWED_HOSTS`): no `X-Frame-Options`, so the content can be framed — limit that with a
  `frame-ancestors` directive.
- The default `sandbox allow-scripts` policy is sent unless you enforce one of your own: `csp` without `reportOnly`, or
  a `Content-Security-Policy` entry in `headers`. Yours replaces it, so give it a `sandbox` directive (add flags such as
  `allow-forms` or `allow-popups` there, never `allow-same-origin`). A report-only `csp` is sent beside the default.
  `csp: false` sends no policy, as up to 1.13. In the sandbox a module script or a font the page loads is a CORS
  request from an opaque origin (`Origin: null`): list `Access-Control-Allow-Origin` in `headers` if a page needs them.
- An `allowedHosts` hostname the MCP listener answers to as well (its `allowedHosts`, the loopback names on a
  loopback bind, or any name when it checks no `Host`: `dnsRebindingProtection.enabled: false`, or a routable bind
  without `allowedHosts`) logs `http.userContent.allowedHosts names <host>, which the MCP listener answers to as well` at
  startup, since the two share cookies whatever their ports.
- It starts with the server (`bootstrap()`, `runUnixSocket()`, the `@FrontMcp` decorator on Node) right after the MCP
  listener, and graceful shutdown closes both. A content listener that cannot start (port in use, `root` missing,
  a header that cannot be sent) fails the startup with `UserContentConfigurationError` or the listen error.
- A serverless handler (`createHandler`), a fetch handler for Workers and edge runtimes (`createFetchHandler`) and
  a stdio server (`runStdio`) open no listener of their own: they ignore the option and log
  `http.userContent is ignored: ...` at startup. Serve the files from your platform's static hosting there.

## Custom HTTP Host (`hostFactory`)

`http.hostFactory` serves the server on a host of your own (Fastify, Koa, ...). It is called with the `http` options
and the options FrontMCP resolved for its built-in host: `cors`, `security` (the Host and Origin check),
`securityHeaders`, `bodyLimit`, `urlencodedLimit` and the timeouts. The host must apply each of them; `hostKit()` from
`@frontmcp/sdk` has the pieces the built-in hosts are made of (`createHostValidationMiddleware`,
`resolveSecurityHeaders`, `answerRequestError`, ...), and `hostKit().createBuiltInHost(options)` is the built-in host
itself.

Prove the host with the conformance kit of `@frontmcp/testing`: it serves a FrontMCP server on the host and checks
each answer (routes and params, the query string, JSON and form bodies and the body limit, the Host and Origin
check, CORS, security headers, ETags, error answers without a stack, `initialize` and `tools/call`, a 2026-07-28
request, SSE, `fetch` routes, `getRequestListener()` and `stop()`):

```typescript
// fastify-host.spec.ts
import { describeHostConformance } from '@frontmcp/testing';

describeHostConformance('fastify', {
  host: (options) => createFastifyHost(options),
  // Optional groups the host leaves out: their cases are reported as skipped with the reason
  unsupported: { 'compressed-bodies': 'the proxy in front decodes bodies' },
});
```

The optional groups are `form-bodies`, `compressed-bodies`, `conditional-requests` and `request-listener`; every
other group is required. `deviations: { '<case id>': 'reason' }` skips a case the host answers differently on
purpose. `hostConformanceSuite(options)` returns the same cases for another test runner.

## Upgrading to 1.15

1.15 changes no default: a 1.14 server is served as before. What is new is opt-in, and each 1.x behaviour that 2.0
changes gives a one-time notice at startup or on first use. `frontmcp upgrade --to 1.15.0` moves the packages and lists
the [1.15 entries](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v1.md#bc-086-115-during-a-rolling-deploy-ending-a-session-that-a-pod-before-115-owns-can-answer-503)
(BC-086 to BC-091) to read; none has an automatic fix.

**What 1.15 adds:**

- The built-in `node:http` host serves a server whose routes and middleware are all FrontMCP's own, without loading
  Express; everything else is served by the same Express app as before
  ([#1536](https://github.com/agentfront/frontmcp/pull/1536)).
- `@frontmcp/host-express` with `expressHost()`, the second argument of `hostFactory` (the resolved host options),
  `getRequestListener()`, `FrontMcpInstance.createRequestListener(config)`, `hostKit()` and
  `future: { builtInHost: true }` ([#1585](https://github.com/agentfront/frontmcp/pull/1585),
  [#1587](https://github.com/agentfront/frontmcp/pull/1587)).
- Web-standard `fetch` routes in `http.routes` ([#1593](https://github.com/agentfront/frontmcp/pull/1593)), the host
  conformance kit in `@frontmcp/testing` ([#1595](https://github.com/agentfront/frontmcp/pull/1595)),
  `@frontmcp/nestjs` ([#1596](https://github.com/agentfront/frontmcp/pull/1596)) and the
  `mount-in-web-frameworks` recipes ([#1597](https://github.com/agentfront/frontmcp/pull/1597)).
- `http.landingPage` ([#1600](https://github.com/agentfront/frontmcp/pull/1600)), `auth.clientCredentials`
  ([#1602](https://github.com/agentfront/frontmcp/pull/1602)) and `future: { reservedClaims: true }`
  ([#1607](https://github.com/agentfront/frontmcp/pull/1607)).
- `frontmcp upgrade` ([#1594](https://github.com/agentfront/frontmcp/pull/1594)), `frontmcp check` and
  `frontmcp eval` ([#1601](https://github.com/agentfront/frontmcp/pull/1601)).

**Notices a 1.14 server may now give.** Each one is logged once per process. Each warning names the `future` flag
that turns the 2.0 behaviour on (`Set future: { builtInHost: true } in @FrontMcp to switch now.`) and ends with a link
to its entry in [`BREAKING_CHANGES.v2.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md).

| Notice starts with                                                                                                                                            | What it asks                                                                                                   | What to do                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /report is the server's own, so Express serves every request.` (or `Middleware on /x ...`, or `... has a path syntax only Express's router matches ...`) | A route or middleware of your own makes Express serve the server; in 2.0 the built-in host serves it (BC2-001) | Write the route as a `fetch` route, or keep Express with `@frontmcp/host-express` and `hostFactory: expressHost()`                                                                     |
| `The installed Express is one the node:http host cannot stand in for ...`                                                                                     | Express 4 with body-parser 1, or a missing `raw-body` or `content-type`, keeps the server on Express (BC2-001) | Install Express 5, `raw-body` and `content-type`, or keep Express with `hostFactory: expressHost()`                                                                                    |
| `A form body (application/x-www-form-urlencoded) is parsed by Express (qs).`                                                                                  | 2.0 parses form fields as flat fields (BC2-004)                                                                | Read nested keys yourself (`"b[c]"`)                                                                                                                                                   |
| `A query string is parsed by Express 4 (qs).`                                                                                                                 | 2.0 parses query strings as flat fields (BC2-004)                                                              | Read nested keys yourself, or move to Express 5                                                                                                                                        |
| `A JSON body in a charset other than UTF-8 is decoded by Express.`                                                                                            | 2.0 answers it `415` (BC2-004)                                                                                 | Have the client send UTF-8 JSON                                                                                                                                                        |
| `getHandler() and FrontMcpInstance.createHandler() return the Express app.`                                                                                   | 2.0 returns a Node request listener (BC2-003)                                                                  | Use `FrontMcpInstance.createRequestListener(config)` or `getRequestListener()`. The `frontmcp build` entries for Vercel and Lambda call `createHandler()`, so those builds give it too |
| `auth.authenticate returned the claim "client_id". ...`                                                                                                       | 2.0 drops the claims that tell a person from a machine from verifier claims (BC2-007)                          | Rename the claim (`upstream_client_id`), then set `future: { reservedClaims: true }`; see `configure-auth`                                                                             |

Under `future: { builtInHost: true }` with `@frontmcp/host-express` installed, the server logs
`Serving HTTP on the Express host of @frontmcp/host-express, which is installed.` instead; nothing to do.

From 1.15.9, `future: { strictRequestHost: true }` turns on the 2.0 checks of what the request Host decides
(client assertions, the issuing server of a token, several allowed hosts in transparent mode). Its three startup
warnings are listed in `configure-auth` (Upgrading to 1.15).

**Opt in early.**

```typescript
@FrontMcp({
  future: { builtInHost: true, reservedClaims: true }, // the 2.0 host and token claims, now
  http: { landingPage: true }, // the 2.0 default
})

// or keep Express, explicitly and with no notice
import { expressHost } from '@frontmcp/host-express'; // npm i @frontmcp/host-express express cors
@FrontMcp({ http: { hostFactory: expressHost() } })
```

Under `future.builtInHost` the built-in host serves every request with no fallback to Express: a form body is parsed
as flat fields, JSON in a charset other than UTF-8 gets `415`, a gzip, deflate or br body is decoded with the body
limit on its decoded size, `getHandler()` returns the request listener, a route path whose syntax only Express's
router matches is refused when it is registered, and an Express-only request or response member throws
`HttpHostFeatureError`, naming it. Those members include `res.type()`, `res.set()`, `res.cookie()`, `res.sendFile()`,
`req.ip` and `req.app`: set headers with `res.setHeader()`. When `@frontmcp/host-express` is installed, the server
uses it instead.

**Prepare for 2.0.** [`BREAKING_CHANGES.v2.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md)
lists what 2.0 makes the default (#1582): the built-in host for every Node server, with Express only through
`@frontmcp/host-express`; `express`, `cors`, `raw-body` and `content-type` no longer peers of `@frontmcp/sdk`;
`getHandler()` returning a request listener; flat form fields and UTF-8 JSON; `fetch` routes as the default style;
the landing page on; and `future.reservedClaims` on. Clear the notices above, run your tests with both `future`
flags set, and add the packages your server uses (`cors` for `http.cors`, Express for the Express host) to your own
dependencies.

## Verification

```bash
# Start with custom port
PORT=8080 frontmcp dev

# Test CORS
curl -v -H "Origin: https://myapp.com" http://localhost:8080/

# Test unix socket
curl --unix-socket /tmp/my-mcp-server.sock http://localhost/
```

## Common Patterns

| Pattern               | Correct                                                      | Incorrect                                    | Why                                                                                                                            |
| --------------------- | ------------------------------------------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Port from environment | `port: Number(process.env.PORT) \|\| 3000`                   | `port: process.env.PORT`                     | The `port` field expects a number; passing a string causes a silent bind failure                                               |
| CORS with credentials | `cors: { origin: ['https://myapp.com'], credentials: true }` | `cors: { origin: true, credentials: true }`  | Browsers reject `Access-Control-Allow-Origin: *` when credentials are enabled; you must list explicit origins                  |
| Unix socket mode      | `socketPath: '/tmp/my-mcp.sock'` with no `port` field        | Setting both `socketPath` and `port`         | When `socketPath` is set, `port` is silently ignored which can cause confusion during debugging                                |
| Entry path prefix     | `entryPath: '/api/mcp'` (no trailing slash)                  | `entryPath: '/api/mcp/'` with trailing slash | Trailing slashes cause double-slash issues in route matching (e.g., `/api/mcp//sse`)                                           |
| Allowing cross-origin | `cors: { origin: ['https://myapp.com'] }`                    | Omitting the `cors` field entirely           | Omitting `cors` (like `cors: false`) sends no CORS headers at all; a browser on another origin needs an explicit `origin` list |

## Verification Checklist

### Configuration

- [ ] `http` block is present in the `@FrontMcp` decorator metadata
- [ ] Port value is a number (not a string) and falls within a valid range (0-65535)
- [ ] If `socketPath` is set, `port` is removed or commented out to avoid confusion
- [ ] `entryPath` does not have a trailing slash

- [ ] `forwardHeaders` names only application headers (`x-acme-*`), and `fetch.forwardCustomHeadersTo` lists every origin that should receive them

### Network Binding

- [ ] If the server must be reachable from another host, `security.bindAddress` or `FRONTMCP_BIND_ADDRESS` is set — the default is loopback-only
- [ ] Containers set `FRONTMCP_BIND_ADDRESS=all` so the published port reaches the process

### CORS

- [ ] `cors` is set only if a browser on another origin needs access — omitting it sends no headers, and a loopback server refuses that origin
- [ ] If `credentials: true`, `origin` lists explicit allowed origins (not `true` or `*`)
- [ ] `maxAge` is set to a reasonable value for production (e.g., `86400` for 24 hours)
- [ ] Dynamic origin function handles `undefined` origin (non-browser requests)

### Custom Routes

- [ ] No custom `path` collides with the MCP entry path, `/sse`, `/message`, `/server-card`, `/oauth/*`, `/.well-known/*`, `/health`, or `/metrics`
- [ ] HTML/binary/stream handlers call `res.setHeader('Content-Type', ...)` (or `res.type(...)`) before `res.send(...)`
- [ ] `auth: true` is set on any route that must require a verified session
- [ ] Large payloads are served via a custom GET route + `resource_link`, not a `@Resource`

### User Content

- [ ] `userContent.port` (or `socketPath`) differs from the MCP listener's, and `root` exists
- [ ] Behind a proxy or on a routable bind, `allowedHosts` names the content hostname
- [ ] `csp` limits what the content may load, and `frame-ancestors` who may frame it
- [ ] A `csp` of your own keeps a `sandbox` directive, and production content is on a registrable domain of its own

### Runtime

- [ ] Server starts and binds to the expected port or socket path
- [ ] `curl -v -H "Origin: <your-origin>" <url>` returns correct `Access-Control-Allow-Origin`
- [ ] Preflight `OPTIONS` requests return `204` with expected CORS headers
- [ ] Custom routes respond as expected (`curl <url>/<your-route>`)

## Troubleshooting

| Problem                                                                    | Cause                                                                                                                                                                            | Solution                                                                                                 |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `EADDRINUSE` on startup                                                    | Another process is already using the configured port                                                                                                                             | Change the port, stop the other process, or use `port: 0` for a random available port                    |
| CORS errors in the browser console                                         | Origin not included in the `cors.origin` list or `credentials: true` with wildcard origin                                                                                        | Add the frontend origin to the `origin` array and ensure credentials and origin settings are compatible  |
| Unix socket file not created                                               | Missing write permissions on the target directory                                                                                                                                | Check directory permissions; a stale `.sock` file from a crashed run is replaced automatically           |
| `UnsafeSocketDirectoryError` at startup                                    | The socket's directory, or one above it, belongs to another user, or is writable by the group or others and has no sticky bit                                                    | Use a directory only you can write to (`chmod 700 <dir>`), such as `~/.frontmcp/sockets`                 |
| `SocketInUseError` / `SocketPathConflictError`                             | A server already listens on the socket, or the path holds a regular file or another user's socket                                                                                | Stop the other server or pick another `socketPath`; FrontMCP never removes these itself                  |
| `403 Invalid Origin header` from a browser app                             | A loopback server refuses an `Origin` that is not its own and not in `cors.origin`                                                                                               | Add the app's origin to `cors.origin` (or set `dnsRebindingProtection.allowedOrigins`)                   |
| Routes return 404 after setting `entryPath`                                | Client is still requesting the root path without the prefix                                                                                                                      | Update client base URL to include the entry path (e.g., `http://localhost:3000/api/mcp`)                 |
| Server binds but external clients cannot connect                           | The default bind address is `127.0.0.1`, which a published container port cannot reach                                                                                           | Set `FRONTMCP_BIND_ADDRESS=all` in the container (or `http.security.bindAddress: 'all'` in the config)   |
| `413 Payload Too Large` with JSON-RPC envelope                             | Request body exceeded `bodyLimit` (default `'4mb'`)                                                                                                                              | Raise `http.bodyLimit` to fit the payload, or move large blobs to a separate upload endpoint             |
| `408 Request Timeout` on a slow upload                                     | The request took longer than `requestTimeout` (default 300 s) to arrive                                                                                                          | Raise `http.requestTimeout` for that deployment, or `0` to wait for ever                                 |
| Server throws at startup mentioning a "reserved" path                      | A custom `http.routes` path collides with the MCP entry path, `/oauth/*`, `/.well-known/*`, `/health`, or `/metrics`                                                             | Rename the custom route to a non-reserved path                                                           |
| Custom route returns JSON when HTML/bytes expected                         | The Express adapter defaults responses to `application/json`                                                                                                                     | Set `res.setHeader('Content-Type', ...)` (or `res.type(...)`) in the handler before sending the body     |
| `@FrontMcp invalid metadata for "http"` at startup naming `forwardHeaders` | A `forwardHeaders` name or glob matches `authorization`, `cookie`, `proxy-*`, a hop-by-hop header, `content-length` or a client-address header (`x-*` matches `x-forwarded-for`) | Name the application headers to keep (`x-acme-*`); read the caller's identity from `this.auth`           |
| `http.userContent: it needs a port or socketPath of its own` at startup    | `userContent.port` or `socketPath` is the MCP listener's                                                                                                                         | Give the content listener a port or socket of its own                                                    |
| `http.userContent is ignored` at startup                                   | The server runs serverless, on Workers or over stdio, where FrontMCP opens no listener                                                                                           | Serve the files from the platform's static hosting, or run a Node HTTP server                            |
| Custom `auth: true` route always returns `401`                             | The request carries no valid bearer token: the caller is missing or anonymous                                                                                                    | Send a valid `Authorization: Bearer <jwt>`, or set `allowAnonymous: true` on a route open to all callers |

## Examples

| Example                                                                              | Level        | Description                                                                                                                      |
| ------------------------------------------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| [`cors-restricted-origins`](../examples/configure-http/cors-restricted-origins.md)   | Basic        | Configure CORS to allow only specific frontend origins with credentials.                                                         |
| [`custom-http-routes`](../examples/configure-http/custom-http-routes.md)             | Intermediate | Mount first-class custom HTTP routes (download, secret-validation POST, auth-gated webhook) on the MCP listener via http.routes. |
| [`entry-path-reverse-proxy`](../examples/configure-http/entry-path-reverse-proxy.md) | Intermediate | Mount the MCP server under a URL prefix for reverse proxy or multi-service setups.                                               |
| [`unix-socket-local`](../examples/configure-http/unix-socket-local.md)               | Intermediate | Bind the server to a unix socket instead of a TCP port for local-only communication.                                             |
| [`user-content-origin`](../examples/configure-http/user-content-origin.md)           | Intermediate | Serve user content (rendered frames, uploads) from a second listener on an origin of its own, with its own Host check and CSP.   |

> See all examples in [`examples/configure-http/`](../examples/configure-http/)

## Reference

- [HTTP Server Docs](https://frontmcp.dev/reference/cli#frontmcp-dev)
- Related skills: `configure-throttle`, `configure-transport`, `setup-redis`, `setup-project`
