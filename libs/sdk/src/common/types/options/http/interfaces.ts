// common/types/options/http/interfaces.ts
// Explicit TypeScript interfaces for HTTP configuration

import { type PeopleAuthOption } from '@frontmcp/auth';

import type { ExpressHostAdapterOptions } from '../../../../server/adapters/host-adapter.shared';
import {
  type FrontMcpServer,
  type HttpMethod,
  type ServerRequest,
  type ServerRequestHandler,
} from '../../../interfaces';

/**
 * Framework-agnostic CORS configuration options.
 */
export interface CorsOptions {
  /**
   * Allowed origins. Can be:
   * - `true` to reflect the request origin (allows all origins with credentials)
   * - A string for a single origin
   * - An array of strings for multiple origins
   * - A function that dynamically determines if an origin is allowed
   */
  origin?:
    | boolean
    | string
    | string[]
    | ((origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => void);

  /**
   * Whether to allow credentials (cookies, authorization headers).
   * @default false
   */
  credentials?: boolean;

  /**
   * How long preflight results can be cached (in seconds).
   */
  maxAge?: number;
}

/** What a web-standard route's `fetch` handler gets besides the `Request`. */
export interface HttpFetchRouteContext {
  /** The path parameters the route's path captured: `{ id: '42' }` for `/files/:id` and `/files/42`. */
  params: Record<string, string>;
  /** With `auth: true`, the caller's verified authorization (as `req.authSession` on a `handler` route). */
  authSession?: ServerRequest['authSession'];
}

/**
 * A web-standard route handler: it takes a web `Request` and returns a `Response`, the same on the built-in
 * `node:http` host, the Express host, `createFetchHandler()` (Workers, Vercel Edge, Deno, Bun) and the serverless
 * builds. The `Request` carries the absolute URL, the headers and the body; the body streams in and is cut at
 * `http.bodyLimit` (reading past it rejects with a 413 error), and the `Response` body streams out.
 */
export type HttpFetchRouteHandler = (request: Request, context: HttpFetchRouteContext) => Response | Promise<Response>;

/**
 * A single first-class custom HTTP route mounted alongside the MCP endpoint, written in one of two styles:
 *
 * - `fetch: (request, { params }) => Response`, the web-standard style, which runs the same on every runtime;
 * - `handler: (req, res, next) => void`, the older style, with the host's `ServerRequest` and `ServerResponse`.
 *
 * `fetch` is the default style.
 *
 * Either way the route shares the configured Host check, CORS policy, security headers, body limit, IP filter and,
 * with `auth: true`, the MCP endpoint's auth.
 *
 * @example
 * ```ts
 * routes: [{ method: 'GET', path: '/files/:id', fetch: (request, { params }) => Response.json({ id: params.id }) }]
 * ```
 *
 * @see HttpOptionsInterface.routes
 */
export type HttpRouteConfig = HttpFetchRouteConfig | HttpHandlerRouteConfig;

/** A web-standard route: {@link HttpRouteConfig} with `fetch`. */
export interface HttpFetchRouteConfig extends HttpRouteBaseConfig {
  /** Answers the request with a `Response`; see {@link HttpFetchRouteHandler}. */
  fetch: HttpFetchRouteHandler;
  handler?: never;
}

/** A route in the older `(req, res, next)` style: {@link HttpRouteConfig} with `handler`. */
export interface HttpHandlerRouteConfig extends HttpRouteBaseConfig {
  /**
   * Route handler. `(req, res, next) => void | Promise<void>`. The older style: prefer `fetch`, which runs the same
   * on every runtime.
   *
   * Respond with `res.status(...).send(...)` / `res.json(...)` or call `next()` to fall through. On the built-in
   * host an Express-only member (`res.type()`, `res.cookie()`, `req.ip`, ...) throws `HttpHostFeatureError`; serve
   * the server on `expressHost()` of `@frontmcp/host-express` to use them.
   *
   * **Content-Type gotcha:** every host defaults a `handler` response to `application/json; charset=utf-8`. HTML,
   * binary, or streaming handlers MUST set their own content type with `res.setHeader('Content-Type', ...)` before
   * sending the body.
   *
   * Every host sets `req.params` before the handler runs: the path's `:name` parts, `{}` when it has none.
   */
  handler: ServerRequestHandler;
  fetch?: never;
}

/** What both styles of {@link HttpRouteConfig} share. */
export interface HttpRouteBaseConfig {
  /** HTTP method to match (e.g. `'GET'`, `'POST'`). */
  method: HttpMethod;

  /**
   * Express-style path to mount the handler at (e.g. `'/download/:id'`).
   *
   * Paths that collide with FrontMCP's reserved surfaces — the resolved MCP
   * entry path (and its `/sse` + `/message` siblings), `/oauth/*`,
   * `/.well-known/*`, `/health`, and `/metrics` — are rejected at startup with
   * a fail-fast error.
   */
  path: string;

  /**
   * When `true`, the request is run through the same `session:verify` flow the
   * MCP endpoint uses. Unauthorized/forbidden requests are short-circuited with
   * a `401`/`403` and a `WWW-Authenticate` header; on success the verified
   * authorization is attached to `req.authSession` (a `fetch` route's
   * `context.authSession`) before the handler runs.
   * A caller the server's auth admits without signing in (`allowAnonymous`,
   * `allowDefaultPublic`, public mode) gets `401` unless `allowAnonymous` is set.
   *
   * @default false (public)
   */
  auth?: boolean;

  /**
   * With `auth: true`, also run the handler for a caller the server's auth admits
   * without signing in, with an `anon:` subject.
   *
   * @default false
   */
  allowAnonymous?: boolean;
}

/**
 * HTTP server configuration options.
 */
export interface HttpOptionsInterface {
  /**
   * Port number to listen on. One order decides the port (BC2-022), most important first: `--port`
   * (`frontmcp dev`), `PORT` in the process environment, a `PORT` in `.env` (applied by ConfigPlugin or
   * `frontmcp dev`), this option, the frontmcp.config port (`FRONTMCP_HTTP_PORT`), then 3000. So a platform
   * that sets `PORT` (Cloud Run, Railway, Heroku) wins over a port set in code.
   * @default 3000
   */
  port?: number;

  /**
   * MCP JSON-RPC entry path ('' or '/mcp').
   * MUST match PRM resourcePath returned in well-known.
   * @default ''
   */
  entryPath?: string;

  /**
   * Custom host factory to provide HTTP server implementation.
   * Can be a FrontMcpServer instance or a factory function. A function gets the HTTP options and, second, the
   * options the built-in host is built with (CORS, security, limits, timeouts), as `expressHost()` of
   * `@frontmcp/host-express` uses them. Without it, the server runs on the built-in `node:http` host.
   */
  hostFactory?:
    FrontMcpServer | ((config: HttpOptionsInterface, hostOptions: ExpressHostAdapterOptions) => FrontMcpServer);

  /**
   * Unix socket path for local-only server mode.
   * When set, the server listens on a Unix socket instead of a TCP port.
   * The entire HTTP feature set (streamable HTTP, SSE, elicitation, sessions)
   * works unchanged over Unix sockets. On POSIX the socket is created 0600, in a
   * directory only the owner can write to (or a sticky one, such as /tmp).
   */
  socketPath?: string;

  /**
   * CORS configuration.
   * - `undefined` (default): NO CORS headers. A cross-origin request still REACHES the server and
   *   is served normally — the browser simply refuses to let the calling page read the response.
   *   CORS is a browser rule, not server-side access control; use auth for that. Set
   *   `{ origin: true }` for the old permissive behaviour.
   * - `false`: same runtime state as the default — no headers; kept so a config can say so
   * - `CorsOptions`: custom CORS configuration. Headers are only sent when `origin` is set to
   *   something other than `false` — `{}` and `{ origin: false }` install no middleware.
   */
  cors?: CorsOptions | false;

  /**
   * Security configuration for transport hardening.
   *
   * The defaults are the SAFE choice: the server binds loopback and sends no CORS headers. Reaching
   * it from another host or another origin is something you opt into — `bindAddress: 'all'`, the
   * `FRONTMCP_BIND_ADDRESS=all` env var (no rebuild; the right fit for a Dockerfile), or a
   * distributed build — and an explicit `cors` config.
   *
   * Set `strict: true` to enable the remaining hardening (DNS rebinding protection) at once.
   */
  security?: SecurityOptions;

  /**
   * Maximum accepted body size for JSON-RPC POST requests parsed via
   * `express.json()`. Accepts the same shape as body-parser:
   *   - `number` of bytes (e.g. `1_048_576`)
   *   - human-readable string (e.g. `'4mb'`, `'500kb'`, `'2gb'`)
   *
   * When omitted, FrontMCP applies a default of `'4mb'`, lifting body-parser's
   * silent 100KB default that previously made base64-encoded blobs (PDFs,
   * DOCXes, large HTML pages) fail with HTTP 413 before reaching tool
   * handlers.
   *
   * Requests exceeding this limit receive a structured JSON-RPC 413 response:
   * `{ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload Too Large', data: { limit, length } } }`.
   *
   * **Security note.** This default trades the implicit 100KB DoS guard for a
   * better developer experience. Deployments exposed to untrusted networks
   * should set an explicit lower bound here (`'500kb'`, `'1mb'`, …) sized for
   * their actual payloads. Body-parser buffers the full body in memory before
   * parsing, so raising this value scales request memory linearly with
   * concurrency.
   *
   * @default '4mb'
   */
  bodyLimit?: number | string;

  /**
   * Maximum accepted body size for `application/x-www-form-urlencoded`
   * requests parsed via `express.urlencoded()`. Same value shape as
   * {@link bodyLimit}.
   *
   * When omitted, falls back to {@link bodyLimit}.
   */
  urlencodedLimit?: number | string;

  /**
   * Milliseconds the Express host waits for the headers of a request before it answers
   * `408 Request Timeout` and closes the connection. `0` waits for ever. A value above a nonzero
   * `requestTimeout` is lowered to it, so the request timeout always holds.
   *
   * @default 60000
   */
  headersTimeout?: number;

  /**
   * Milliseconds the Express host waits for a whole request, headers and body, before it answers
   * `408 Request Timeout` and closes the connection. `0` waits for ever. It bounds how long the
   * request takes to arrive, not the response: SSE and Streamable HTTP streams stay open as long
   * as they need. Raise it for a route that receives slow, large uploads.
   *
   * @default 300000
   */
  requestTimeout?: number;

  /**
   * Connections the server's listener holds at once; it closes one more without an answer. An open
   * SSE or Streamable HTTP stream holds its connection, so set it above the streams you expect.
   *
   * @default no limit
   */
  maxConnections?: number;

  /**
   * JSON and form requests whose body may still be arriving at the same time. One more answers the
   * request that has waited longest with `503` and `Retry-After`, and closes its connection; while an
   * earlier answer on that connection is still open, it closes without the `503`. A body arrives before the caller
   * is signed in, so `maxPendingBodies` times `bodyLimit` (or a larger `urlencodedLimit`) is the most memory these
   * bodies hold.
   *
   * @default no limit
   */
  maxPendingBodies?: number;

  /**
   * First-class custom HTTP routes served beside the MCP endpoint. Each route
   * shares the configured CORS, body limits, and security middleware. Use these
   * for out-of-band byte delivery (file/stream/binary downloads), health probes
   * beyond `/health`, webhooks, or any non-JSON-RPC surface the MCP channel
   * cannot serve. A `fetch` route runs the same on every runtime; a `handler`
   * route is the older style.
   *
   * Routes are public by default; set `auth: true` to gate a route behind the
   * MCP `session:verify` flow. Paths that collide with reserved FrontMCP
   * surfaces are rejected at startup.
   *
   * @see HttpRouteConfig
   */
  routes?: HttpRouteConfig[];

  /** How people sign in to the `@HttpRoute` pages; see {@link HttpAuthOptions}. */
  auth?: HttpAuthOptions;

  /**
   * Response security headers (`X-Content-Type-Options`, `X-Frame-Options`,
   * `Strict-Transport-Security`, `Content-Security-Policy`, custom headers).
   *
   * `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY` are sent by
   * default, and `X-Powered-By` is never sent. Precedence per header: this
   * option, then the `FRONTMCP_HSTS` / `FRONTMCP_FRAME_OPTIONS` /
   * `FRONTMCP_CONTENT_TYPE_OPTIONS` / `FRONTMCP_CSP_*` env vars, then the
   * default. Set a header to `false` to omit it.
   */
  securityHeaders?: SecurityHeadersOptions;

  /**
   * More request headers to keep in the request context's `metadata.customHeaders`, besides the
   * `x-frontmcp-*` headers it always keeps: header names or globs (`x-acme-*`), matched without
   * regard to case. A tool reads them as `this.context.metadata.customHeaders['x-acme-tenant']`.
   *
   * - `authorization`, `cookie`, `set-cookie`, `proxy-*`, hop-by-hop headers and the client-address
   *   headers `host`, `forwarded`, `x-forwarded-*` and `x-real-ip` are never kept: a name or glob
   *   that matches one (`x-*` matches `x-forwarded-for`) fails at startup.
   * - The debug request log still redacts credential-looking headers (`x-acme-api-key`).
   * - `this.fetch()` sends a kept header upstream only to the origins
   *   `fetch.forwardCustomHeadersTo` lists.
   *
   * @example ['x-acme-*', 'x-request-source']
   */
  forwardHeaders?: string[];

  /**
   * A small HTML page served when a browser opens the MCP URL: a `GET` on the MCP path whose `Accept` names
   * `text/html` and not `text/event-stream`. It shows the server's name, version and description, the tools an
   * anonymous caller may list, how to add the server to Claude Code, Cursor, VS Code and ChatGPT, and, when the
   * server has auth, that signing in happens in the client. An MCP client's requests are answered as before.
   *
   * The page runs no scripts: it is sent with `Content-Security-Policy: default-src 'none'` and a hash for its one
   * style sheet, and every value from the server's metadata is escaped. `render` replaces the page.
   *
   * The MCP URL it shows is built as the OAuth discovery documents build theirs: `FRONTMCP_PUBLIC_URL` when set, else
   * the request's `Host` and scheme (`https` when TLS ends in this process, and in production on Vercel), with
   * `X-Forwarded-Host` and `X-Forwarded-Proto` read only under `FRONTMCP_TRUST_PROXY`. Behind another proxy that ends
   * TLS, set one of them.
   *
   * It answers before the caller is verified: a `throttle.global` keyed on the caller (the production default) or by
   * a function counts it under the client IP, and a `'session'`, `'userId'` or `'tenant'` limit does not count it.
   *
   * On by default since 2.0; `false` turns it off, and a browser `GET` on the MCP path then gets an error, as in 1.x.
   *
   * @default true
   */
  landingPage?: boolean | LandingPageOptions;

  /**
   * A second listener that serves static user content from its own origin, apart from the MCP
   * and API routes, which it never answers. It starts and stops with the server. Only a Node HTTP
   * server opens it: serverless, fetch (Workers) and stdio servers ignore it with a startup warning.
   * Another port is another origin but the same cookie host: its files are sent with a sandbox
   * policy by default, and a production server serves them from a registrable domain of its own.
   * It serves files through Express: install `@frontmcp/host-express`, `express` and `cors`. See {@link UserContentOptions}.
   */
  userContent?: UserContentOptions;
}

/** The landing page; see {@link HttpOptionsInterface.landingPage}. */
export interface LandingPageOptions {
  /**
   * Builds the page in place of the built-in one. A string is sent as HTML with the same headers, with a policy that
   * allows inline styles and `https:` images but no scripts; a `Response` is sent as it is. Escape what you take
   * from `info`: names and descriptions come from the server's code and its tools.
   */
  render?: (info: LandingPageInfo) => string | Response | Promise<string | Response>;
}

/** What the landing page shows, from the server card's fields and the tools an anonymous caller may list. */
export interface LandingPageInfo {
  /** The server's name: the registry name when `registry.name` is set, else `info.name`. */
  name: string;
  title?: string;
  version: string;
  /** `registry.description`. */
  description?: string;
  websiteUrl?: string;
  /** The MCP endpoint's URL, as the server card names it. */
  url: string;
  /** The name the install snippets give the server: `info.name` with only letters, digits, `-` and `_`. */
  installName: string;
  /** Whether the server has auth; a client then signs in when it connects. */
  hasAuth: boolean;
  /** The tools `tools/list` gives an anonymous caller, so none when the server needs sign-in to list. */
  tools: Array<{ name: string; title?: string; description?: string }>;
}

/** The user-content listener; see {@link HttpOptionsInterface.userContent}. */
export interface UserContentOptions {
  /** TCP port, on the main listener's bind address. Required unless `socketPath` is set; `0` lets the OS choose. */
  port?: number;

  /** Unix socket path, created like the main listener's (owner-only). When set, `port` is ignored and Host is not checked. */
  socketPath?: string;

  /**
   * Directory the files are served from; relative paths resolve against the working directory.
   * Dotfiles, paths outside it (a symlink pointing outside it included) and directory listings get 404;
   * `index.html` is served for a directory.
   */
  root: string;

  /**
   * Allowed `Host` header values (e.g. `['content.example.com', 'localhost:3001']`). Unset: the
   * loopback names with the bound port on a loopback bind; on a routable bind, no Host check, with
   * a startup warning naming this option. A hostname the MCP listener answers to as well is
   * warned about at startup: the two would share cookies.
   */
  allowedHosts?: string[];

  /** Response headers sent on every response, after the default `X-Content-Type-Options: nosniff`. */
  headers?: Record<string, string>;

  /**
   * Content Security Policy sent on every response. Unset, or report-only, every response also carries
   * `Content-Security-Policy: sandbox allow-scripts`, which gives each file an opaque origin: its scripts run, but
   * cannot read or set cookies, use storage, or send same-site requests. Browsers keep cookies per host, not per
   * port, so without it a file on another port of the MCP listener's host could act for that host. A policy of
   * your own (here, or a `Content-Security-Policy` entry in `headers`) replaces it, so add a `sandbox` directive to
   * it; `false` sends none. In production, serve user content from a registrable domain of its own.
   */
  csp?: UserContentCspOptions | false;
}

/** The user-content listener's Content Security Policy. */
export interface UserContentCspOptions {
  /** Directive name to value. Arrays are joined with a space; `''` emits a value-less directive. */
  directives: Record<string, string | string[]>;
  /** Appended as `report-uri`. */
  reportUri?: string;
  /** Send `Content-Security-Policy-Report-Only` instead of enforcing. */
  reportOnly?: boolean;
}

/** Authentication of the `@HttpRoute` pages, apart from the MCP endpoint's `auth`. */
export interface HttpAuthOptions {
  /**
   * People auth. `'loopback-token'`: a token printed once at startup (on stderr while it is a terminal, see
   * `startupToken`) buys one-time sign-in codes
   * (`POST /_frontmcp/people/code` with `Authorization: Bearer <token>`, or `this.get(LoopbackTokenAuth).createCode()`
   * in a tool); the person opens `/_frontmcp/people/login?code=…`, whose page posts the code back and gets an
   * HttpOnly, SameSite=Strict session cookie. With it set, routes need a signed-in person unless they say
   * `auth: 'public'`. Sessions are kept in the server's `redis`, else its `sqlite`, else a Redis or SQLite
   * `auth.tokenStorage`, so a restart signs no one out; `store: false` keeps them in memory. With
   * `elicitation.persistent.storage` in Cloudflare D1 or a Durable Object, codes and sessions are kept there, and
   * `await this.get(LoopbackTokenAuth).issueCode({ subject })` makes the codes. No token is printed on an edge runtime.
   */
  people?: PeopleAuthOption;
}

/** CSP configuration for {@link SecurityHeadersOptions.csp}. */
export interface CspHeaderOptions {
  /** Emit the CSP header. When omitted, `FRONTMCP_CSP_ENABLED` decides. */
  enabled?: boolean;
  /** Directive name to value. Arrays are joined with a space; `''` emits a value-less directive. */
  directives?: Record<string, string | string[]>;
  /** Appended as `report-uri`. */
  reportUri?: string;
  /** Send `Content-Security-Policy-Report-Only` instead of enforcing. */
  reportOnly?: boolean;
}

/** Response security headers applied by the Express host and the web-fetch handler. */
export interface SecurityHeadersOptions {
  /** `Strict-Transport-Security` value, or `false` to omit. */
  hsts?: string | false;
  /** `X-Content-Type-Options` value. @default 'nosniff' */
  contentTypeOptions?: string | false;
  /** `X-Frame-Options` value. @default 'DENY' */
  frameOptions?: string | false;
  /** Additional headers, sent verbatim. */
  custom?: Record<string, string>;
  /** Content Security Policy. */
  csp?: CspHeaderOptions;
}

/**
 * Security options for transport hardening.
 */
export interface SecurityOptions {
  /**
   * Enable strict security defaults: DNS rebinding protection, and loopback binding for a
   * standalone deployment. A distributed deployment still binds all interfaces — peers have to
   * reach it — so strict mode does not change binding there.
   *
   * Strict mode does NOT change CORS. Omitting `cors` already sends no headers; an explicit
   * `{ origin: true }` stays permissive whatever `strict` says.
   * @default false
   */
  strict?: boolean;

  /**
   * Network bind address override.
   * - `'loopback'`: bind to 127.0.0.1 (local access only)
   * - `'all'`: bind to 0.0.0.0 (all interfaces)
   * - string: specific IP address
   *
   * Resolved in this order, first match wins:
   * 1. this option
   * 2. the `FRONTMCP_BIND_ADDRESS` env var (`'all'` / `'loopback'` / an address)
   * 3. strict mode — '0.0.0.0' when distributed, '127.0.0.1' otherwise
   * 4. a distributed deployment — '0.0.0.0'
   * 5. the default — '127.0.0.1'
   */
  bindAddress?: 'loopback' | 'all' | string;

  /**
   * DNS rebinding protection configuration.
   * When enabled, validates Host and Origin headers on incoming requests.
   */
  dnsRebindingProtection?: {
    /** Set `false` to turn host/origin header validation off. @default true */
    enabled?: boolean;
    /**
     * Allowed Host header values (e.g., ['localhost:3001', 'api.example.com']). Unset: derived from the listener and
     * enforced on a loopback bind or with an issuer, whether or not `allowedOrigins` is set.
     */
    allowedHosts?: string[];
    /**
     * Allowed Origin header values (e.g., ['https://app.example.com']). A request with no Origin is always allowed,
     * and an empty list allows no Origin. Unset on a loopback bind: the server's own origins, its issuer and the
     * `cors.origin` list.
     */
    allowedOrigins?: string[];
  };
}
