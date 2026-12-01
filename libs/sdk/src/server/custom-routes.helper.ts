// server/custom-routes.helper.ts
//
// First-class custom HTTP routes (issue #465).
//
// The low-level plumbing (`registerRoute`) already exists on the host adapter.
// This helper exposes the config-level `http.routes` surface: it validates each
// route path against FrontMCP's reserved surfaces (fail-fast on collisions),
// optionally wraps the handler in the MCP `session:verify` auth flow, and
// registers it on the active server.
//
// Registration happens from the scope (not the bare server instance) because:
//   1. `auth: true` runs `scope.runFlow('session:verify', ...)`, which only the
//      scope can dispatch.
//   2. The reserved-path guard needs the *resolved* MCP entry path, which the
//      scope computes from `entryPath` + `routeBase` (split-by-app aware).

import { buildUnauthorizedHeader, isAnonymousSubject } from '@frontmcp/auth';

import {
  challengeHeaders,
  FlowControl,
  getRequestBaseUrl,
  httpRespond,
  normalizeEntryPrefix,
  normalizeScopeBase,
  ServerRequestTokens,
  type FrontMcpLogger,
  type FrontMcpServer,
  type HttpMethod,
  type HttpOutput,
  type HttpRouteConfig,
  type ServerRequest,
  type ServerRequestHandler,
  type ServerResponse,
} from '../common';
import { parseByteLimit } from '../transport/body-limit';
import { flowErrorToHttpOutput } from '../transport/flow-error-output';
import { fetchRouteHandler } from './fetch-route.bridge';
import { sdkHttpHandler } from './sdk-http-handler';
import { writeHttpResponse } from './server.validation';

/** Shape of the `session:verify` flow output we care about here. */
export type VerifyResult =
  | { kind: 'authorized'; authorization: unknown }
  | { kind: 'unauthorized'; prmMetadataHeader: string }
  | { kind: 'forbidden'; prmMetadataHeader: string };

/**
 * Dispatch the MCP `session:verify` flow for a request. The scope passes a thin
 * closure over its generic `runFlow` so this helper stays decoupled from the
 * scope's flow-name typing.
 */
export type VerifySessionFn = (request: ServerRequest) => Promise<VerifyResult | undefined>;

/** Dispatch the `http:ip-filter` flow; it answers with the rejection, or nothing when the caller may proceed. */
export type CheckClientIpFn = (request: ServerRequest, response: ServerResponse) => Promise<HttpOutput | undefined>;

/** Where a route is registered: the scope, which records it for the web-fetch adapter and mounts it on the host. */
export type HttpRouteRegistrar = Pick<FrontMcpServer, 'registerRoute'>;

/** A route a scope registered, with its guards (`http:ip-filter`, `session:verify`) wrapped around its handler. */
export interface RegisteredHttpRoute {
  method: HttpMethod;
  path: string;
  handler: ServerRequestHandler;
}

export interface RegisterCustomHttpRoutesArgs {
  /** Custom routes from `http.routes`. */
  routes: HttpRouteConfig[] | undefined;
  /** Where the routes are registered. */
  server: HttpRouteRegistrar;
  /** Runs `session:verify` for `auth: true` routes. */
  verifySession: VerifySessionFn;
  /** Runs `http:ip-filter` before every route (GHSA-hwfp-xv2f-fr8g). */
  checkClientIp: CheckClientIpFn;
  /** Resolved gateway entry path (e.g. `''` or `'/mcp'`). */
  entryPath: string;
  /** Per-app / per-scope route base (e.g. `''` or `'/billing'`). */
  routeBase: string;
  /** The health probe paths the server answers (`/healthz`, `/readyz` or the configured ones). */
  healthPaths?: readonly string[];
  /** `http.bodyLimit`, which a `fetch` route's streamed body is cut at. @default '4mb' */
  bodyLimit?: number | string;
  logger: FrontMcpLogger;
}

/**
 * Error thrown when a custom `http.routes` path collides with a FrontMCP
 * reserved surface. Fail-fast at startup rather than silently shadowing (or
 * being shadowed by) the MCP endpoint / discovery / health surfaces.
 */
export class ReservedRouteCollisionError extends Error {
  constructor(
    public readonly method: string,
    public readonly path: string,
    public readonly reserved: string,
  ) {
    super(
      `Custom http.route "${method} ${path}" collides with the reserved FrontMCP path "${reserved}". ` +
        `Reserved prefixes are the MCP entry path (and its /sse, /message and /server-card siblings), ` +
        `/oauth/*, /.well-known/*, /health, /metrics, and the health probe paths (/healthz, /readyz ` +
        `unless health.healthzPath / health.readyzPath move them). Choose a different path.`,
    );
    this.name = 'ReservedRouteCollisionError';
  }
}

/**
 * Build the exact-match + prefix reserved-path set for the resolved MCP base.
 *
 * - Exact matches: the MCP base itself, `<base>/sse`, `<base>/message`,
 *   `<base>/server-card`, `/health`, `/metrics`, and the health probe paths the server answers.
 * - Prefix matches: `/oauth`, `/.well-known` (any sub-path is reserved).
 */
export function computeReservedPaths(
  entryPath: string,
  routeBase: string,
  healthPaths: readonly string[] = [],
): { exact: Set<string>; prefixes: string[] } {
  const prefix = normalizeEntryPrefix(entryPath);
  const base = normalizeScopeBase(routeBase);
  const mcpBase = `${prefix}${base}`; // '' | '/mcp' | '/mcp/billing'

  const exact = new Set<string>([
    mcpBase === '' ? '/' : mcpBase,
    `${mcpBase}/sse`,
    `${mcpBase}/message`,
    `${mcpBase}/server-card`,
    '/health',
    '/metrics',
    ...healthPaths.map(normalizeForCompare),
  ]);

  return { exact, prefixes: ['/oauth', '/.well-known'] };
}

/** Normalize a path for collision comparison: strip trailing slash (except root), lowercase nothing (paths are case-sensitive). */
function normalizeForCompare(path: string): string {
  if (path.length > 1 && path.endsWith('/')) return path.slice(0, -1);
  return path;
}

/**
 * Throw {@link ReservedRouteCollisionError} when `path` collides with a
 * reserved FrontMCP surface. Express path params (`:id`) and wildcards in the
 * *custom* path are compared literally — only the static prefix matters for the
 * reserved-surface check, so a route like `/files/:id` never collides unless it
 * is literally under `/oauth`, `/.well-known`, etc.
 */
export function assertNotReserved(
  method: string,
  path: string,
  reserved: { exact: Set<string>; prefixes: string[] },
): void {
  const normalized = normalizeForCompare(path);

  if (reserved.exact.has(normalized)) {
    throw new ReservedRouteCollisionError(method, path, normalized);
  }

  for (const prefix of reserved.prefixes) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      throw new ReservedRouteCollisionError(method, path, prefix);
    }
  }
}

/** The answer when a route's guard throws, as the MCP endpoint answers: 400 for a refused `Mcp-Session-Id`. */
function guardFailureOutput(error: unknown): HttpOutput {
  return (
    flowErrorToHttpOutput(error) ?? {
      kind: 'text',
      status: 500,
      body: 'Internal Server Error',
      contentType: 'text/plain; charset=utf-8',
    }
  );
}

/** Whether a verified authorization names no signed-in caller, as `allowAnonymous` or public mode admits one. */
export function isAnonymousAuthorization(authorization: unknown): boolean {
  return isAnonymousSubject((authorization as { user?: { sub?: unknown } } | undefined)?.user?.sub);
}

/** The 401 a route that needs a token answers an anonymous caller, with the MCP endpoint's challenge. */
export function anonymousCallerRefusal(request: ServerRequest, entryPath = '', routeBase = ''): HttpOutput {
  const resource = `${normalizeEntryPrefix(entryPath)}${normalizeScopeBase(routeBase)}`;
  const prmUrl = `${getRequestBaseUrl(request)}/.well-known/oauth-protected-resource${resource}`;
  return httpRespond.unauthorized({ headers: { 'WWW-Authenticate': buildUnauthorizedHeader(prmUrl) } });
}

/** How `wrapWithAuth` treats a caller the server's auth admits without signing in. */
export interface WrapWithAuthOptions {
  /** Run the handler for an anonymous caller too. @default false: it gets 401 */
  allowAnonymous?: boolean;
  /** The MCP endpoint's entry path and route base, for the challenge of that 401. */
  entryPath?: string;
  routeBase?: string;
}

/**
 * Wrap a user route handler in the MCP `session:verify` auth flow. On
 * unauthorized/forbidden the request is short-circuited with a 401/403 carrying
 * the `WWW-Authenticate` header (mirroring `http.request.flow.ts`), and an
 * anonymous caller gets 401 unless `allowAnonymous`; on success
 * the verified authorization is attached to `req.authSession` (and the internal
 * auth token) before the user handler runs.
 */
export function wrapWithAuth(
  handler: ServerRequestHandler,
  verifySession: VerifySessionFn,
  logger: FrontMcpLogger,
  options: WrapWithAuthOptions = {},
): ServerRequestHandler {
  return async (req: ServerRequest, res: ServerResponse, next) => {
    let result: VerifyResult | undefined;
    try {
      result = await verifySession(req);
    } catch (error) {
      // `session:verify` resolves its outcome as a return value, but guard for
      // the FlowControl('respond') envelope in case it ever escapes.
      if (error instanceof FlowControl && error.type === 'respond') {
        result = error.output as VerifyResult;
      } else {
        return writeHttpResponse(res, guardFailureOutput(error));
      }
    }

    if (!result || result.kind === 'unauthorized') {
      logger.verbose('custom-route auth: unauthorized');
      return writeHttpResponse(
        res,
        httpRespond.unauthorized({
          headers: result?.kind === 'unauthorized' ? challengeHeaders(result.prmMetadataHeader) : undefined,
        }),
      );
    }

    if (result.kind === 'forbidden') {
      logger.verbose('custom-route auth: forbidden (insufficient scope)');
      return writeHttpResponse(
        res,
        httpRespond.forbidden({
          headers: challengeHeaders(result.prmMetadataHeader),
        }),
      );
    }

    if (!options.allowAnonymous && isAnonymousAuthorization(result.authorization)) {
      logger.verbose('custom-route auth: anonymous caller');
      return writeHttpResponse(res, anonymousCallerRefusal(req, options.entryPath, options.routeBase));
    }

    // Authorized — attach auth to the request for the user handler.
    req.authSession = result.authorization as ServerRequest['authSession'];
    req[ServerRequestTokens.auth] = result.authorization as never;
    routeRuns.get(req)?.onAdmitted?.();
    return handler(req, res, next);
  };
}

/** The run of a request to a host-mounted route: settled once its handler settled; told once its auth admitted it. */
interface RouteRun {
  settled: Promise<void>;
  onAdmitted?: () => void;
}

/** The run of each request a host-mounted route took. */
const routeRuns = new WeakMap<object, RouteRun>();

/** Settles once the handler of the host-mounted route that admitted `request` settled; `undefined` for none. */
export function routeHandlerSettled(request: object): Promise<void> | undefined {
  return routeRuns.get(request)?.settled;
}

/** Call `listener` once the auth of an `auth: true` route admitted `request`, before its handler runs. */
export function onRouteRequestAdmitted(request: object, listener: () => void): void {
  const run = routeRuns.get(request);
  if (run) run.onAdmitted = listener;
}

/** Answer a route with the `throttle.ipFilter` rejection before its handler, or its auth, runs. */
export function wrapWithIpFilter(handler: ServerRequestHandler, checkClientIp: CheckClientIpFn): ServerRequestHandler {
  return async (req: ServerRequest, res: ServerResponse, next) => {
    let settle: () => void = () => undefined;
    routeRuns.set(req, { settled: new Promise<void>((resolve) => (settle = resolve)) });
    try {
      let rejection: HttpOutput | undefined;
      try {
        rejection = await checkClientIp(req, res);
      } catch (error) {
        rejection = guardFailureOutput(error);
      }
      if (rejection) return writeHttpResponse(res, rejection);
      return await handler(req, res, next);
    } finally {
      settle();
    }
  };
}

/**
 * Register all configured custom HTTP routes on the active server.
 *
 * No-op when `routes` is empty/undefined. Throws {@link ReservedRouteCollisionError}
 * (fail-fast) on the first path that collides with a reserved surface — so a
 * misconfiguration aborts boot instead of silently mis-mounting.
 */
export function registerCustomHttpRoutes(args: RegisterCustomHttpRoutesArgs): void {
  const { routes, server, verifySession, checkClientIp, entryPath, routeBase, healthPaths, logger } = args;
  if (!routes || routes.length === 0) return;

  const reserved = computeReservedPaths(entryPath, routeBase, healthPaths);
  const bodyLimit = parseByteLimit(args.bodyLimit);

  for (const route of routes) {
    assertNotReserved(route.method, route.path, reserved);

    const routeHandler = route.fetch ? fetchRouteHandler(route.fetch, bodyLimit) : route.handler;
    const handler =
      route.auth === true
        ? wrapWithAuth(routeHandler, verifySession, logger, {
            allowAnonymous: route.allowAnonymous,
            entryPath,
            routeBase,
          })
        : routeHandler;
    const guarded = wrapWithIpFilter(handler, checkClientIp);
    // A fetch route is FrontMCP's own: the node:http host serves it without falling back to Express
    server.registerRoute(route.method, route.path, route.fetch ? sdkHttpHandler(guarded) : guarded);
    logger.info(`Registered custom http route: ${route.method} ${route.path}${route.auth ? ' (auth)' : ''}`);
  }
}
