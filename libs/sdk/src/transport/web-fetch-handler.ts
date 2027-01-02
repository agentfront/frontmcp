/**
 * Web-standard `fetch` handler for FrontMCP — the V8-isolate adapter (Cloudflare
 * Workers, Deno Deploy, Bun) where Node `http` objects don't exist.
 *
 * It does NOT bypass the request pipeline: it translates the native Web
 * `Request` into the normalized `ServerRequest`, runs the SAME `http:request`
 * flow every other transport runs (auth, quota, router, audit, metrics + hooks),
 * and renders the flow's normalized `httpOutput` back to a Web `Response`. The
 * flow's web-mode MCP execute stage (`handleWebFetch`) produces the MCP response
 * via the SDK's `WebStandardStreamableHTTPServerTransport`. The adapter itself
 * only handles transport-level concerns — CORS, liveness probes, and entry-path
 * routing, Host validation — which are not flow stages, and it supplies the
 * platform's peer address, which the flows' `checkIpFilter` stage decides on.
 */
import {
  getAsyncContextMode,
  ReceivedBytes,
  runCancellable,
  runRequestExclusive,
  setWorkerBindings,
  SharedRun,
} from '@frontmcp/utils';

import { type HttpMethod, type ServerRequest } from '../common/interfaces/server.interface';
import { type HttpOutput } from '../common/schemas/http-output.schema';
import { ServerRequestTokens } from '../common/tokens/server.tokens';
import { type CorsOptions } from '../common/types/options/http/interfaces';
import { type MetricsOptionsInterface } from '../common/types/options/metrics';
import { normalizeEntryPrefix, normalizeScopeBase, resolveEntryPath } from '../common/utils/path.utils';
import { leaveRequest } from '../context/frontmcp-context-storage';
import { MCP_ERROR_CODES, PayloadTooLargeError } from '../errors';
import { findStartupMisconfiguration, misconfigurationBody } from '../errors/misconfiguration';
import { machineIdHeader } from '../ha/ha-headers';
import { isReadyzEnabled, keepsLegacyHealthRoute } from '../health/health.routes';
import { isLandingPageRequest } from '../landing-page/landing-page.request';
import { serverCardPath } from '../mcp-registry/mcp-registry.utils';
import { MetricsPathConflictError } from '../metrics/metrics.errors';
import { metricsPath, renderMetricsScrape, type MetricsHttpResult } from '../metrics/metrics.routes';
import { type MetricsService } from '../metrics/metrics.service';
import { type Scope } from '../scope/scope.instance';
import { unreadCharsetMessage, unreadCharsetOf } from '../server/adapters/media-type';
import { resolveHttpCors } from '../server/middleware/cors-env';
import { allowedCorsOrigin } from '../server/middleware/cors-preflight';
import { resolveSecurityHeaders } from '../server/middleware/csp.middleware';
import {
  compileHostValidation,
  validateHostHeaders,
  type CompiledHostValidation,
} from '../server/security/host-validation';
import {
  allowedHostsFromEnv,
  corsAllowedOrigins,
  deriveAllowedHosts,
  deriveAllowedOrigins,
  isLoopbackAddress,
} from '../server/security/resolve-allowed-hosts';
import { parseByteLimit } from './body-limit';
import { flowErrorToHttpOutput } from './flow-error-output';
import { mcpFlowErrorOutput } from './mcp-refusal';
import { serveHttpRouteWeb } from './web-http-route';
import { renderHttpOutputToWebResponse } from './web-response.renderer';
import { type WebStandardMcpPair } from './web-standard-mcp';

/**
 * The host execution context — its `waitUntil` keeps the worker alive past the
 * `fetch` return so a streaming (SSE) response body, and the background tasks,
 * jobs and workflows the request started, can finish. A long-lived Node server
 * needs none, and on Vercel it is found when it is not passed; a V8 isolate needs it.
 * Deno's `info` and Bun's `server` arrive here too, carrying the client address.
 */
export interface FetchHandlerCtx {
  waitUntil?(promise: Promise<unknown>): void;
  /** Deno `ServeHandlerInfo.remoteAddr`. */
  remoteAddr?: { hostname?: string };
  /** Bun `Server.requestIP`. */
  requestIP?(request: Request): { address?: string } | null;
}

const CLOUDFLARE_WORKERS_USER_AGENT = 'Cloudflare-Workers';

function isCloudflareWorkersRuntime(request: Request): boolean {
  if (typeof navigator !== 'undefined' && navigator.userAgent === CLOUDFLARE_WORKERS_USER_AGENT) return true;
  const cloudflareProperties = (request as Request & { cf?: unknown }).cf;
  return typeof cloudflareProperties === 'object' && cloudflareProperties !== null;
}

/**
 * Whether `wrangler dev` runs this Worker. Nothing in a request tells it from a deployed one; the bundle does, into
 * which wrangler writes the NODE_ENV of its shell, else `development` to run it locally and `production` to deploy it.
 * `[vars]` hold for both, so this reads the literal a bundler replaces and not `getNodeEnv()`, which prefers `[vars]`.
 */
function isLocalWorker(): boolean {
  return process.env['NODE_ENV'] === 'development';
}

/**
 * Peer addresses of requests that were re-buffered by the body limit. A rebuilt `Request` has no
 * connection context (Bun's `requestIP` looks the peer up from the original), so the address is
 * resolved before the swap and carried here.
 */
const carriedPeerAddresses = new WeakMap<Request, string | undefined>();

/** The request the runtime handed over for one the body limit re-buffered: its signal tells when the client closes it. */
const sentRequests = new WeakMap<Request, Request>();

/** The platform's peer address, the web-fetch analog of `req.socket.remoteAddress` (GHSA-p3qf-fcwm-35x4). */
function resolvePeerAddress(request: Request, ctx: FetchHandlerCtx | undefined): string | undefined {
  if (carriedPeerAddresses.has(request)) return carriedPeerAddresses.get(request);
  if (typeof ctx?.requestIP === 'function') return ctx.requestIP(request)?.address;
  if (typeof ctx?.remoteAddr?.hostname === 'string') return ctx.remoteAddr.hostname;
  if (!isCloudflareWorkersRuntime(request)) return undefined;
  // Cloudflare's edge overwrites this header on every request into a deployed Worker; elsewhere a caller wrote it.
  return isLocalWorker() ? '127.0.0.1' : (request.headers.get('cf-connecting-ip') ?? undefined);
}

/** The URL of a `Host` header's name and port, or undefined when it names none. */
function urlOfHost(host: string): URL | undefined {
  try {
    return new URL(`http://${host}`);
  } catch {
    return undefined;
  }
}

/** A Web-standard fetch handler: `(request, ctx?, env?) => Promise<Response>`. */
export type WebFetchHandler = (request: Request, ctx?: FetchHandlerCtx, env?: unknown) => Promise<Response>;

/**
 * Routes an MCP request to a stateful session host (a Cloudflare Durable Object)
 * instead of handling it statelessly. Receives the per-request `env` (for the DO
 * binding). Returns a `Response` when it routed the request, a transport for
 * the `http:request` flow to hand the request to once it admitted the caller
 * (see `openHostedSession`), or `undefined` to fall through to stateless
 * handling (e.g. the binding isn't present).
 */
export type WebFetchSessionRouter = (
  request: Request,
  env: unknown,
  ctx?: FetchHandlerCtx,
) => Promise<Response | WebStandardMcpPair | undefined>;

/**
 * CORS for the web-fetch adapter — the transport-level analog of the Express
 * host's `cors` middleware (CORS is an adapter concern, not a flow stage), so a
 * browser MCP client (e.g. the MCP Inspector in "Direct" mode) can connect.
 */
export interface WebFetchCorsOptions {
  /** Allowed origin: `true` reflects the request `Origin`, `'*'` allows any, a specific origin / list, or a function asked for each request. */
  origin?: CorsOptions['origin'];
  /** Allowed methods. Default `GET, POST, OPTIONS, DELETE`. */
  methods?: string[];
  /** Allowed request headers. Default: reflect `Access-Control-Request-Headers`, else a sensible MCP set. */
  headers?: string[];
  /** Response headers exposed to the browser. Default `Mcp-Session-Id, WWW-Authenticate`. */
  exposeHeaders?: string[];
  /** Send `Access-Control-Allow-Credentials: true`. Default `false`. */
  credentials?: boolean;
  /** `Access-Control-Max-Age` (seconds) on the preflight response. */
  maxAge?: number;
}

/**
 * Map the scope's Express-style `http.cors` to the web-fetch adapter's CORS
 * options so a single `@FrontMcp({ http: { cors } })` config drives CORS on both
 * the Node host and the worker.
 */
function mapHttpCors(httpCors: CorsOptions | false | undefined): WebFetchCorsOptions | undefined {
  if (!httpCors) return undefined; // `false` or unset → CORS off
  const { origin, credentials, maxAge } = httpCors;
  return { origin, credentials, maxAge };
}

type CorsOriginFunction = Extract<CorsOptions['origin'], (...args: never[]) => void>;

/** An origin function whose rejection, when it is async, reaches its callback. */
function withRejectionsReported(decide: CorsOriginFunction): CorsOriginFunction {
  return (requestOrigin, callback) => {
    Promise.resolve(decide(requestOrigin, callback)).catch(callback);
  };
}

export interface CreateWebFetchHandlerOptions {
  /**
   * Path the MCP endpoint (both Streamable HTTP `POST` and the SSE `GET`
   * stream) is served at. **Config-driven**: when omitted, it falls back to the
   * scope's `http.entryPath` (the same gateway prefix the Express host mounts
   * under), and to the worker root `/` when that too is unset. So one config
   * decides the path — set `http.entryPath: '/mcp'` for `<domain>/mcp`, or leave
   * it for `mcp.<domain>` at root. The worker serves exactly that one path.
   *
   * An explicit value here overrides the config. A trailing slash is normalized
   * (`/mcp/` matches `/mcp`). An array opts into a custom multi-path allow-list.
   * Requests to any other path (besides {@link
   * CreateWebFetchHandlerOptions.healthPaths}) get a 404.
   */
  entryPath?: string | string[];
  /**
   * Paths answered with a liveness/readiness 200 instead of being routed to
   * the MCP transport. Defaults to `/healthz` and `/readyz`.
   */
  healthPaths?: string[];
  /**
   * CORS for browser MCP clients (Inspector "Direct" mode, web apps). A
   * transport-adapter concern, not a flow stage. **Config-driven**: when
   * omitted, it mirrors the scope's `http.cors` (the same config the Express
   * host uses), so `@FrontMcp({ http: { cors } })` covers both. An explicit
   * value here overrides that.
   */
  cors?: WebFetchCorsOptions;
  /**
   * Optional stateful-session router (Cloudflare Durable Object host). When set,
   * MCP requests at the entry path are offered to it first; if it returns a
   * `Response` the request was routed to a session DO, otherwise handling falls
   * through to the stateless path. CORS / health / entry-path routing stay here
   * in the adapter regardless.
   */
  sessionRouter?: WebFetchSessionRouter;
  /**
   * The `/metrics` endpoint (`@FrontMcp({ metrics: { enabled: true, auth } })`).
   * `createFetchHandler()` passes the server's service here, as the Express
   * host registers it as a route, so both answer the same scrape.
   */
  metrics?: { service: MetricsService; config: MetricsOptionsInterface };
}

/** Render a metrics scrape as a Web `Response`. */
function metricsResponse(result: MetricsHttpResult): Response {
  if (result.kind === 'json') return Response.json(result.body, { status: result.status, headers: result.headers });
  return new Response(result.body, { status: result.status, headers: result.headers });
}

/**
 * Build a Web-standard fetch handler for a Scope. A request handed to it inside another request, by a tool for
 * example, is a request of its own, with what it was sent with; the other one goes on unchanged.
 *
 * @example
 * ```ts
 * const handler = createWebFetchHandler(scope);
 * export default { fetch: (request) => handler(request) };
 * ```
 */
export function createWebFetchHandler(scope: Scope, options: CreateWebFetchHandlerOptions = {}): WebFetchHandler {
  return buildWebFetchHandler(scope, options);
}

/**
 * {@link createWebFetchHandler}, with the entry paths a 404 lists: by default the handler's own, and every endpoint's
 * when it serves one endpoint of several.
 */
function buildWebFetchHandler(
  scope: Scope,
  options: CreateWebFetchHandlerOptions,
  listedEntryPaths?: readonly string[],
): WebFetchHandler {
  const httpConfig = scope.metadata.http;
  const healthConfig = scope.metadata.health ?? {};
  // `health.enabled: false` turns the probes off entirely; an explicit
  // `options.healthPaths` keeps the legacy static-`ok` behaviour for those paths.
  const healthEnabled = healthConfig.enabled !== false;
  // The static `/health` stays while the probes are off, unless `health.keepLegacyRoute` is false (BC2-021)
  const legacyHealthRoute = keepsLegacyHealthRoute(healthConfig);
  const healthzPath = healthConfig.healthzPath ?? '/healthz';
  const readyzPath = healthConfig.readyzPath ?? '/readyz';
  const readyzEnabled = isReadyzEnabled(healthConfig);
  const bodyLimit = parseByteLimit(httpConfig?.bodyLimit);
  const securityHeaders = resolveSecurityHeaders(httpConfig?.securityHeaders);
  // Normalize a path: ensure a leading slash, drop a trailing slash (keeping
  // root as `/`). So `/mcp`, `/mcp/`, and a configured `mcp` all compare equal.
  const normalizePath = (p: string): string => {
    const withSlash = p.startsWith('/') ? p : `/${p}`;
    // Linear trailing-slash trim. Avoids the polynomial-backtracking `/\/+$/`
    // regex on an attacker-controlled path (CodeQL js/polynomial-redos): a path
    // of many '/' would make that regex O(n²). Keeps root as `/`.
    let end = withSlash.length;
    while (end > 1 && withSlash.charCodeAt(end - 1) === 47 /* '/' */) end--;
    return withSlash.slice(0, end);
  };
  // The single MCP endpoint path, driven by config: explicit option → scope's
  // `http.entryPath` (the Express gateway prefix) → worker root `/`. The worker
  // serves exactly where it's configured (not a guessed `/` + `/mcp` set); an
  // explicit array still opts into a multi-path allow-list.
  const rawEntry = options.entryPath ?? (normalizeEntryPrefix(resolveEntryPath(httpConfig?.entryPath)) || '/');
  const entryPaths = new Set((Array.isArray(rawEntry) ? rawEntry : [rawEntry]).map(normalizePath));
  // CORS: explicit option wins, else mirror the scope's `http.cors`.
  const cors = options.cors ?? mapHttpCors(resolveHttpCors(httpConfig?.cors));
  const corsEnabled = cors?.origin !== undefined && cors.origin !== false;

  // Host / Origin validation (GHSA-mc9g-v2cp-vfff) — the same rules the Express
  // host applies, from the same module, so the two adapters cannot diverge.
  //
  // A worker is reached under hostnames this process cannot enumerate, so the
  // hosts an operator names, in `allowedHosts` or `FRONTMCP_ALLOWED_HOSTS`, and a
  // configured `allowedOrigins` are what applies there. A request
  // whose peer the platform reports as loopback (Deno, Bun), and any request into
  // a Worker that `wrangler dev` runs, is a local server's, which answers its
  // loopback names only, as the Express host does for a loopback bind.
  const rebinding = httpConfig?.security?.dnsRebindingProtection;
  const rebindingOff = rebinding?.enabled === false;
  const hostList = rebinding?.allowedHosts ?? allowedHostsFromEnv();
  // The URL of a request spells an IP address in its shortest form, and its `Host` header as the client wrote it
  const namedHosts = hostList?.length ? hostList.flatMap((host) => [host, urlOfHost(host)?.host ?? host]) : undefined;
  const configuredHostValidation =
    rebindingOff || (!namedHosts && rebinding?.allowedOrigins === undefined)
      ? undefined
      : compileHostValidation({ allowedHosts: namedHosts, allowedOrigins: rebinding?.allowedOrigins });
  const loopbackDefaultApplies = !rebindingOff && !namedHosts;
  const corsOriginsForLoopback = corsAllowedOrigins(cors && { origin: cors.origin });
  const loopbackValidationByPort = new Map<string, CompiledHostValidation>();
  /** The loopback allow-list for the port a request was served on. */
  const loopbackHostValidation = (url: URL): CompiledHostValidation => {
    let compiled = loopbackValidationByPort.get(url.port);
    if (!compiled) {
      const port = url.port ? Number(url.port) : undefined;
      compiled = compileHostValidation({
        allowedHosts: deriveAllowedHosts({ bindAddress: '127.0.0.1', port }),
        allowedOrigins:
          rebinding?.allowedOrigins ??
          (corsOriginsForLoopback ? deriveAllowedOrigins({ port, extraOrigins: corsOriginsForLoopback }) : undefined),
      });
      loopbackValidationByPort.set(url.port, compiled);
    }
    return compiled;
  };
  /** The rules a request is checked against, or undefined when none apply. */
  const hostValidationFor = (
    request: Request,
    url: URL,
    ctx: FetchHandlerCtx | undefined,
  ): CompiledHostValidation | undefined => {
    if (loopbackDefaultApplies && isLoopbackAddress(resolvePeerAddress(request, ctx))) {
      return loopbackHostValidation(url);
    }
    return configuredHostValidation;
  };

  /** The origin `cors` allows for a request, or undefined; an origin function that fails refuses it. */
  const allowedOriginFor = async (request: Request): Promise<string | undefined> => {
    const requestOrigin = request.headers.get('origin') ?? undefined;
    const origin = cors?.origin;
    if (origin === true) return requestOrigin || '*';
    if (typeof origin !== 'function') return allowedCorsOrigin({ origin }, requestOrigin);
    try {
      return await allowedCorsOrigin({ origin: withRejectionsReported(origin) }, requestOrigin);
    } catch (error) {
      scope.logger.warn('[web-fetch] The http.cors.origin function failed, so the origin is refused.', error);
      return undefined;
    }
  };

  /** CORS response headers for this request (empty when CORS is off / origin not allowed). */
  const corsHeadersFor = async (request: Request): Promise<Record<string, string>> => {
    if (!corsEnabled) return {};
    const allowOrigin = await allowedOriginFor(request);
    // Also on a refusal: a cache must not give it to an origin that is allowed
    const vary: Record<string, string> = cors?.origin === '*' ? {} : { Vary: 'Origin' };
    if (!allowOrigin) return vary;
    const h: Record<string, string> = {
      ...vary,
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': (cors!.methods ?? ['GET', 'POST', 'OPTIONS', 'DELETE']).join(', '),
      'Access-Control-Allow-Headers': (
        cors!.headers ?? [
          request.headers.get('access-control-request-headers') ||
            'content-type, authorization, mcp-session-id, mcp-protocol-version, last-event-id',
        ]
      ).join(', '),
      'Access-Control-Expose-Headers': (cors!.exposeHeaders ?? ['Mcp-Session-Id', 'WWW-Authenticate']).join(', '),
    };
    if (cors!.credentials) h['Access-Control-Allow-Credentials'] = 'true';
    if (cors!.maxAge !== undefined) h['Access-Control-Max-Age'] = String(cors!.maxAge);
    return h;
  };

  /** Reconstruct a Response with CORS headers merged in (preserves a streaming body); keeps a flow's own CORS (the server card). */
  const withCors = (response: Response, corsHeaders: Record<string, string>): Response => {
    if (!corsEnabled || response.headers.has('access-control-allow-origin')) return response;
    const headers = new Headers(response.headers);
    const { Vary: vary, ...corsOnly } = corsHeaders;
    for (const [k, v] of Object.entries(corsOnly)) headers.set(k, v);
    if (vary) headers.append('Vary', vary);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };

  // `/metrics`, when the server enabled it (the same path the Express host registers).
  const metrics = options.metrics?.config.enabled === true ? options.metrics : undefined;
  const metricsEndpoint = metrics ? normalizePath(metricsPath(metrics.config)) : undefined;
  if (metrics && metricsEndpoint && entryPaths.has(metricsEndpoint)) {
    throw new MetricsPathConflictError(metricsPath(metrics.config));
  }

  /**
   * Merge the resolved security headers into a response without overriding ones the flow already
   * set, and without `X-Frame-Options` where the response's own CSP names its `frame-ancestors`
   * (a `'direct-url'` widget page), as browsers ignore it there. A distributed instance also names
   * itself on every response (`X-FrontMCP-Machine-Id`), exactly as the Express host does.
   */
  const withSecurityHeaders = (response: Response): Response => {
    const headers = new Headers(response.headers);
    const namesFrameAncestors = /(^|;)\s*frame-ancestors\b/i.test(headers.get('content-security-policy') ?? '');
    for (const [k, v] of Object.entries(securityHeaders)) {
      if (namesFrameAncestors && k.toLowerCase() === 'x-frame-options') continue;
      if (!headers.has(k)) headers.set(k, v);
    }
    const machineId = machineIdHeader();
    if (machineId) headers.set(machineId[0], machineId[1]);
    headers.delete('x-powered-by');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };

  const handleRequest = async (request: Request, ctx?: FetchHandlerCtx, env?: unknown): Promise<Response> => {
    // The stores named by a Worker binding (cloudflare-kv, -d1, -durable-object) read it from this env.
    setWorkerBindings(env);
    const url = new URL(request.url);

    // Host validation runs FIRST, before CORS preflight, health probes and any
    // routing — a request naming a host this server does not answer to is not
    // answered at all.
    const hostValidation = hostValidationFor(request, url, ctx);
    if (hostValidation) {
      // The host the request is served under, and the `Host` header when it names another one
      const hostHeader = request.headers.get('host');
      const rejection =
        validateHostHeaders(
          {
            host: url.host,
            forwardedHost: request.headers.get('x-forwarded-host') ?? undefined,
            origin: request.headers.get('origin') ?? undefined,
          },
          hostValidation,
        ) ??
        (hostHeader && hostHeader !== url.host
          ? // A loopback peer's Host header is checked against the loopback names at its own port, as miniflare sends one
            validateHostHeaders(
              { host: hostHeader },
              hostValidationFor(request, urlOfHost(hostHeader) ?? url, ctx) ?? hostValidation,
            )
          : undefined);
      if (rejection) {
        return Response.json({ error: rejection.error, message: rejection.message }, { status: rejection.status });
      }
    }

    const corsHeaders = await corsHeadersFor(request);
    // CORS preflight — answer OPTIONS directly (transport-adapter concern), except the public server card's.
    if (corsEnabled && request.method === 'OPTIONS' && url.pathname !== serverCardPath(scope)) {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const unread = refuseUnreadCharset(request);
    if (unread) return withCors(unread, corsHeaders);

    // Body size limit (`http.bodyLimit`) — enforced before routing, like the
    // Express body parsers, so an oversized body is never buffered.
    const limited = await enforceBodyLimit(request, bodyLimit, ctx);
    if (limited instanceof Response) return withCors(limited, corsHeaders);
    request = limited;

    // Liveness/readiness — cheap, no MCP server spin-up. A probe is a GET, as on the Node server: other methods go on.
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      (options.healthPaths
        ? options.healthPaths.includes(url.pathname)
        : healthEnabled || (legacyHealthRoute && url.pathname === '/health'))
    ) {
      const isReadyz = !options.healthPaths && url.pathname === readyzPath && readyzEnabled;
      const isHealthz = options.healthPaths
        ? url.pathname !== '/readyz'
        : url.pathname === healthzPath || url.pathname === '/health';
      if (isReadyz && scope.healthService) {
        const readiness = await scope.healthService.getReadyz();
        return withCors(
          Response.json(
            { ...readiness, transport: 'web-fetch' },
            { status: readiness.status === 'ready' ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
          ),
          corsHeaders,
        );
      }
      if (isHealthz || isReadyz || options.healthPaths) {
        return withCors(
          Response.json(
            { status: 'ok', server: scope.metadata.info, transport: 'web-fetch' },
            { headers: { 'Cache-Control': 'no-store' } },
          ),
          corsHeaders,
        );
      }
    }

    // After the health probes, which the Express host also registers first.
    if (metrics && metricsEndpoint === normalizePath(url.pathname) && request.method === 'GET') {
      const refused = await ipFilterRejectionWeb(scope, request, ctx, env);
      if (refused) return withCors(refused, corsHeaders);
      const scrape = renderMetricsScrape(
        metrics.service,
        metrics.config,
        request.headers.get('authorization') ?? undefined,
      );
      return withCors(metricsResponse(scrape), corsHeaders);
    }

    // MCP is served only at the configured entry path(s). Everything else is
    // NOT auto-404'd: auth / well-known / OAuth endpoints (PRM + AS metadata,
    // /oauth/authorize|token|register|callback, JWKS, /userinfo) are real flows
    // that self-select by path/canActivate. The Express host mounts them as
    // middleware; the Worker has no middleware server, so we dispatch the
    // matching flow here through the SAME flow pipeline (hookable) instead of
    // hand-rolling discovery. Trailing slashes are normalized.
    // An `@HttpRoute` may serve a page load on the entry path itself, so a route claims its request first.
    const onEntryPath = entryPaths.has(normalizePath(url.pathname));
    if (!onEntryPath || claimedByHttpRoute(scope, request, url)) {
      const flowResponse = await runMatchingHttpFlowWeb(scope, request, { ctx, env });
      if (flowResponse) return withCors(flowResponse, corsHeaders);
    }
    if (!onEntryPath) {
      return withCors(
        Response.json({ error: 'Not Found', entryPaths: listedEntryPaths ?? [...entryPaths] }, { status: 404 }),
        corsHeaders,
      );
    }

    // Run the request through the REAL `http:request` flow (auth, quota, router,
    // audit, metrics + hooks) — the worker is just another adapter; the flow
    // decides. The flow's `handleWebFetch` execute stage produces the MCP
    // response via the WebStandard transport, carried back as a `web-response`
    // output. We render whatever normalized output the flow emits (a 401 from
    // the auth stage, the MCP response, etc.) to a Web `Response`.
    // Stateful sessions: offer the request to the Durable Object session router
    // first. If it routed (returned a Response), use it; otherwise run the flow
    // here, on the router's transport or statelessly. A browser opening the MCP
    // URL needs no session of its own.
    const opensLandingPage = isLandingPageRequest(scope, {
      method: request.method,
      path: url.pathname,
      accept: request.headers.get('accept'),
    });
    const routed = opensLandingPage ? undefined : await options.sessionRouter?.(request, env, ctx);
    if (routed && !('transport' in routed)) return withCors(routed, corsHeaders);

    const rendered = await runHttpRequestFlowWeb(scope, request, { ctx, env, persistent: routed });
    // `next`/`handled`/no-output means no MCP handler claimed the request.
    return withCors(rendered ?? Response.json({ error: 'Not Found' }, { status: 404 }), corsHeaders);
  };

  return function handle(request: Request, ctx?: FetchHandlerCtx, env?: unknown): Promise<Response> {
    const answer = async () => withSecurityHeaders(await handleRequest(request, ctx, env));
    // What runs before the request's flow (the readiness probes, the session router) leaves the sender's request too.
    // Without native async context, that would touch the request holding the turn, which this one still waits for.
    return getAsyncContextMode() === 'native' ? runCancellable(ctx, () => leaveRequest(answer)) : answer();
  };
}

/**
 * A fetch handler for every scope of a server, each served at its path (`<entryPath>`, or `<entryPath>/<appId>` for a
 * `splitByApp` or `standalone` app's own scope), exactly where the Node server serves it: with `splitByApp` nothing is
 * served at the entry path itself. A request goes to the scope whose path is the longest prefix of the request's, else
 * to the scope at the entry path, else to `primary`, which also answers the health probes and `/metrics` and is the
 * only scope offered to `sessionRouter`. A scope's `@HttpRoute` claims its request first. A 404 lists every scope's path.
 */
export function createServerFetchHandler(
  primary: Scope,
  scopes: readonly Scope[],
  options: CreateWebFetchHandlerOptions = {},
): WebFetchHandler {
  const routes = scopes
    .map((scope) => ({
      scope,
      basePath: `${normalizeEntryPrefix(scope.entryPath)}${normalizeScopeBase(scope.routeBase)}`,
    }))
    .sort((a, b) => b.basePath.length - a.basePath.length);
  const endpointPaths = routes.map(({ basePath }) => basePath || '/');
  const handlers = routes.map(({ scope, basePath }) => {
    const scopeOptions = {
      ...options,
      entryPath: basePath || '/',
      ...(scope !== primary && { metrics: undefined, sessionRouter: undefined }),
    };
    return { scope, basePath, handler: buildWebFetchHandler(scope, scopeOptions, endpointPaths) };
  });
  const primaryRoute = handlers.find((route) => route.scope === primary) ?? handlers[handlers.length - 1];
  // In the order the Express host mounts the scopes' flows, so a path two scopes' routes serve goes to the same one.
  const inScopeOrder = scopes.flatMap((scope) => handlers.filter((route) => route.scope === scope));
  const isUnder = (path: string, basePath: string) =>
    basePath !== '' && (path === basePath || path.startsWith(`${basePath}/`));

  // `/metrics` is answered by `primary`, so another scope served at or above it would take the scrape
  const metricsConfig = options.metrics?.config;
  if (metricsConfig?.enabled === true) {
    const metricsEndpoint = normalizeEntryPrefix(metricsPath(metricsConfig));
    if (handlers.some(({ scope, basePath }) => scope !== primary && isUnder(metricsEndpoint, basePath))) {
      throw new MetricsPathConflictError(metricsPath(metricsConfig));
    }
  }

  return (request, ctx, env) => {
    const url = new URL(request.url);
    const path = scopePathOf(url.pathname);
    const route =
      inScopeOrder.find(({ scope }) => claimedByHttpRoute(scope, request, url)) ??
      handlers.find(({ basePath }) => isUnder(path, basePath)) ??
      handlers.find(({ basePath }) => basePath === '') ??
      primaryRoute;
    return route.handler(request, ctx, env);
  };
}

const WELL_KNOWN_SEGMENT = /\/\.well-known\/[^/]+/;

/**
 * The path a request routes on among scopes. A discovery document names its scope after, inside or before
 * `/.well-known/<name>` (`makeWellKnownPaths`), so that segment is dropped and the rest picks the scope.
 */
function scopePathOf(pathname: string): string {
  return pathname.replace(WELL_KNOWN_SEGMENT, '') || '/';
}

/** The 415 of the Node hosts to a JSON or form body in a charset other than UTF-8; undefined for any other request. */
function refuseUnreadCharset(request: Request): Response | undefined {
  const charset = request.body ? unreadCharsetOf(request.headers.get('content-type') ?? '') : undefined;
  if (charset === undefined) return undefined;
  const error = { code: MCP_ERROR_CODES.INVALID_REQUEST, message: unreadCharsetMessage(charset) };
  return Response.json({ jsonrpc: '2.0', id: null, error }, { status: 415 });
}

function payloadTooLarge(limit: number, length?: number): Response {
  const error = new PayloadTooLargeError(limit, length);
  return Response.json({ jsonrpc: '2.0', error: error.toJsonRpcError(), id: null }, { status: 413 });
}

/**
 * Enforce `http.bodyLimit` on a Web `Request`. A declared `content-length` over
 * the limit is refused without reading anything. Every other body is read through
 * a byte counter and refused as soon as it crosses the limit: the declared length
 * is only a claim, and a `Request` can carry a larger body than its header says.
 * Returns the request to continue with (re-buffered), or a 413 `Response`.
 */
async function enforceBodyLimit(
  request: Request,
  limit: number,
  ctx: FetchHandlerCtx | undefined,
): Promise<Request | Response> {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || !request.body) return request;

  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) return payloadTooLarge(limit, length);
  }

  const peerAddress = resolvePeerAddress(request, ctx);
  const reader = request.body.getReader();
  const received = new ReceivedBytes(limit);
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return payloadTooLarge(limit, total);
    }
    received.add(value);
  }
  const body = received.take();
  const rebuilt = new Request(request.url, { method: request.method, headers: request.headers, body });
  carriedPeerAddresses.set(rebuilt, peerAddress);
  sentRequests.set(rebuilt, request);
  return rebuilt;
}

/**
 * Run a Web `Request` through the `http:request` flow and render its normalized
 * output to a Web `Response`. Shared by {@link createWebFetchHandler} (stateless)
 * and the Durable Object session host (which passes its `persistent` transport
 * so the GET notification stream + server push work). Returns `undefined` when
 * the flow produced no response (`next`/`handled`) — the caller decides the
 * fallback (typically 404). `isAdmitted` says that the host which handed the
 * request on ran this flow for it, and so verified its caller; `isCounted`, that
 * `throttle.global` does not count it here again (the request that opens a session).
 */
export async function runHttpRequestFlowWeb(
  scope: Scope,
  request: Request,
  opts: {
    ctx?: FetchHandlerCtx;
    env?: unknown;
    persistent?: WebStandardMcpPair;
    isAdmitted?: boolean;
    isCounted?: boolean;
  } = {},
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const serverRequest = await toServerRequest(request, url, opts.ctx, opts.persistent, opts.env);
  if (opts.isAdmitted) serverRequest[ServerRequestTokens.admitted] = true;
  if (opts.isCounted) serverRequest[ServerRequestTokens.counted] = true;
  let output: HttpOutput | undefined;
  try {
    // A request of its own, also when a tool or another request sends it; one at a time in a browser build without
    // AsyncContext.
    output = (await runRequestExclusive(() =>
      leaveRequest(() =>
        scope.runFlow('http:request', {
          request: serverRequest,
          response: {},
        } as never),
      ),
    )) as HttpOutput | undefined;
  } catch (error) {
    output = mcpFlowErrorOutput(error, { body: serverRequest.body, logger: scope.logger });
  }
  return output ? renderHttpOutputToWebResponse(output) : undefined;
}

/**
 * Dispatch a non-entry-path request through the FrontMCP flow that claims it
 * (auth / well-known / oauth flows match by `middleware.path` + `canActivate`),
 * else through the HTTP route the scope registered for it (`http.routes`,
 * channel webhooks), guards included. Mirrors the Express host's dispatch for
 * runtimes with no middleware server (Cloudflare Worker / web-fetch). Returns
 * the rendered Web `Response`, or `undefined` when nothing matches (caller 404s).
 *
 * Carries the worker `ctx` and `env` for the same reason `http:request` does:
 * an auth or OAuth flow on a Worker reaches its bindings only through
 * `ServerRequestTokens.webEnv`, and dropping them here would leave exactly the
 * flows that need a KV-backed store without one.
 */
export async function runMatchingHttpFlowWeb(
  scope: Scope,
  request: Request,
  opts: { ctx?: FetchHandlerCtx; env?: unknown } = {},
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const serverRequest = await toServerRequest(request, url, opts.ctx, undefined, opts.env);
  const flowName = await scope.findHttpFlowName(serverRequest);
  if (!flowName) return serveHttpRouteWeb(scope.httpRoutes, serverRequest, scope.logger);
  let output: HttpOutput | undefined;
  try {
    output = (await runRequestExclusive(() =>
      leaveRequest(() =>
        scope.runFlow(flowName, {
          request: serverRequest,
          response: {},
        } as never),
      ),
    )) as HttpOutput | undefined;
  } catch (error) {
    output = flowErrorToHttpOutput(error);
  }
  return output ? renderHttpOutputToWebResponse(output) : undefined;
}

/** The `throttle.ipFilter` answer for a request the handler serves itself (`/metrics`), or undefined to serve it. */
async function ipFilterRejectionWeb(
  scope: Scope,
  request: Request,
  ctx: FetchHandlerCtx | undefined,
  env: unknown,
): Promise<Response | undefined> {
  const serverRequest = await toServerRequest(request, new URL(request.url), ctx, undefined, env);
  let output: HttpOutput | undefined;
  try {
    output = (await runRequestExclusive(() =>
      scope.runFlow('http:ip-filter', { request: serverRequest, response: {} } as never),
    )) as HttpOutput | undefined;
  } catch (error) {
    output = flowErrorToHttpOutput(error);
  }
  return output ? renderHttpOutputToWebResponse(output) : undefined;
}

/** Whether an `@HttpRoute` of the scope serves this request, read from its method, path and headers alone. */
function claimedByHttpRoute(scope: Scope, request: Request, url: URL): boolean {
  const table = scope.httpRouteTable;
  if (!table) return false;
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => (headers[name] = value));
  return table.match({ method: request.method, path: url.pathname, headers }) !== undefined;
}

/**
 * Build the normalized `ServerRequest` the flow consumes from a Web `Request`,
 * and carry the native Web `Request` (+ worker ctx) on it under the web tokens
 * so the flow's `handleWebFetch` stage can hand a fresh, unread request to the
 * WebStandard transport. The incoming body is read once (to populate
 * `request.body` for the router / intent decision) and re-attached to the fresh
 * request for the transport.
 */
async function toServerRequest(
  request: Request,
  url: URL,
  ctx?: FetchHandlerCtx,
  persistent?: WebStandardMcpPair,
  env?: unknown,
): Promise<ServerRequest> {
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    headers[k] = v;
  });
  // A Web `Request` carries its address in its URL; runtimes don't always add a
  // `Host` header (and `new Request(url)` never does). The resource URL, the
  // issuer and the same-origin checks read `Host` and the scheme, so take both
  // from the URL rather than build them from nothing (`http://undefined`). The
  // URL is the runtime's own address for the request, so it also wins over a
  // `Host` header that disagrees with it: a header an intermediary or a caller
  // set must not choose the issuer, the token audience or the discovery URLs.
  // Behind a proxy that rewrites the URL, pin FRONTMCP_PUBLIC_URL (or trust the
  // proxy's X-Forwarded-Host with FRONTMCP_TRUST_PROXY).
  headers['host'] = url.host;

  const parameters = new Map<string, string | string[]>();
  url.searchParams.forEach((v, k) => {
    const existing = parameters.get(k);
    if (existing === undefined) parameters.set(k, v);
    else if (Array.isArray(existing)) existing.push(v);
    else parameters.set(k, [existing, v]);
  });
  const query: Record<string, string | string[]> = Object.fromEntries(parameters);

  const method = request.method.toUpperCase() as HttpMethod;
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const bodyBytes = hasBody
    ? await request.arrayBuffer().then(
        (buffer) => new Uint8Array(buffer),
        () => undefined,
      )
    : undefined;
  const rawBody = bodyBytes ? new TextDecoder().decode(bodyBytes) : '';
  let body: unknown;
  if (rawBody) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = rawBody;
    }
  }

  // A fresh Web Request for the transport — the original body stream is consumed
  // above, and the WebStandard transport reads the body itself.
  const init: RequestInit = { method: request.method, headers: request.headers };
  if (rawBody) (init as RequestInit & { body: string }).body = rawBody;
  const webRequest = new Request(url.toString(), init);

  const serverRequest = {
    method,
    // The scheme the client used, as Express reports it (`req.protocol`).
    protocol: url.protocol.slice(0, -1),
    path: url.pathname,
    url: url.pathname + url.search,
    headers,
    query,
    body,
    bodyBytes,
    socket: { remoteAddress: resolvePeerAddress(request, ctx) },
  } as unknown as ServerRequest;

  const tokenized = serverRequest as unknown as Record<PropertyKey, unknown>;
  tokenized[ServerRequestTokens.webRequest] = webRequest;
  tokenized[ServerRequestTokens.sentWebRequest] = sentRequests.get(request) ?? request;
  tokenized[ServerRequestTokens.webCtx] = ctx;
  tokenized[ServerRequestTokens.webEnv] = env;
  if (persistent) tokenized[ServerRequestTokens.webTransport] = persistent;
  return serverRequest;
}

/**
 * Render the configuration fault behind a server that failed to build as a Web
 * `Response`, or `undefined` when the error is not one. The lazy scope build
 * that `createFetchHandler` memoizes happens BEFORE any flow exists: it fails
 * on a coded error (a `JwtSecretRequiredError` thrown while the auth instance
 * is constructed) or on a validation error, which there is the configuration's
 * (CONFIG_INVALID).
 *
 * An error thrown inside a flow (a `SessionSecretRequiredError` during
 * `session:verify`) answers the same structured body through
 * `flowErrorToHttpOutput`, which recognizes the coded errors only: a
 * validation error a request raised is not the configuration's.
 */
export function misconfigurationResponse(error: unknown): Response | undefined {
  const misconfiguration = findStartupMisconfiguration(error);
  if (!misconfiguration) return undefined;
  return Response.json(misconfigurationBody(misconfiguration), { status: 500 });
}

/** The first retry of a failed deferred server build waits this long; each failure doubles it. */
const STARTUP_RETRY_MIN_MS = 1_000;
/** Longest wait between two attempts of a failed deferred server build. */
const STARTUP_RETRY_MAX_MS = 60_000;

/**
 * A server built on its first request (an edge isolate, a Durable Object), shared by every request
 * that arrives while it builds, and built outside all of them.
 *
 * A failed build is not retried by every request: the failure is kept, and requests are refused
 * with it, until a retry delay has passed (1 s after the first failure, doubling up to 60 s). The
 * first request after that tries again. A successful build is kept for the isolate's lifetime.
 *
 * On a Worker the build goes on when the request that started it ends, as {@link SharedRun} does: a request that waits
 * for a build the platform ended starts it again.
 */
export interface DeferredServerBuild<T, A = void> {
  /**
   * The built server. Starts a build when none has succeeded and none is due to wait; otherwise
   * joins the build in flight, or rejects with the last failure while its retry delay lasts.
   */
  get(arg: A): Promise<T>;
  /** Seconds until a refused request may try again (at least 1), or 0 when nothing has failed. */
  retryAfterSeconds(): number;
}

/**
 * Create a {@link DeferredServerBuild}. `onFailure` sees each failed attempt once (to log its cause),
 * not each request refused with it. `arg` is what the request that starts a build passes to it (a
 * Worker's `env`, say).
 */
export function createDeferredServerBuild<T, A = void>(
  build: (arg: A) => Promise<T>,
  options: { onFailure?: (error: unknown) => void; now?: () => number } = {},
): DeferredServerBuild<T, A> {
  const now = options.now ?? Date.now;
  const builds = new SharedRun<T>();
  let built: { value: T } | undefined;
  let failure: { error: unknown; retryAt: number; count: number } | undefined;

  const buildOnce = async (arg: A): Promise<T> => {
    const failures = failure?.count ?? 0;
    let value: T;
    try {
      value = await build(arg);
    } catch (error) {
      if (built) return built.value;
      const delay = Math.min(STARTUP_RETRY_MAX_MS, STARTUP_RETRY_MIN_MS * 2 ** failures);
      failure = { error, retryAt: now() + delay, count: failures + 1 };
      options.onFailure?.(error);
      throw error;
    }
    failure = undefined;
    // Should two builds ever run beside each other, one serves, and what the other holds may be the first one's too
    built ??= { value };
    return built.value;
  };

  return {
    get(arg: A): Promise<T> {
      if (built) return Promise.resolve(built.value);
      if (!builds.isRunning && failure && now() < failure.retryAt) return Promise.reject(failure.error);
      return builds.join(() => (built ? Promise.resolve(built.value) : buildOnce(arg)));
    },
    retryAfterSeconds(): number {
      if (!failure) return 0;
      return Math.max(1, Math.ceil((failure.retryAt - now()) / 1000));
    },
  };
}

/**
 * The answer to a request a server that could not be built refuses: a recognized configuration
 * fault as `500 server_misconfigured` (see {@link misconfigurationResponse}), anything else (a
 * remote that refused the connection, a package that failed to load) as `503 server_unavailable`
 * with `Retry-After`. Neither echoes the error, whose cause only the server log shows.
 */
export function startupFailureResponse(error: unknown, retryAfterSeconds = 1): Response {
  const misconfigured = misconfigurationResponse(error);
  if (misconfigured) return misconfigured;
  return Response.json(
    {
      error: 'server_unavailable',
      code: 'SERVER_START_FAILED',
      message:
        'The server failed to start, so it refuses requests. Its log has the cause; a request after the ' +
        'Retry-After delay tries to start it again.',
    },
    { status: 503, headers: { 'Retry-After': String(Math.max(1, retryAfterSeconds)) } },
  );
}
