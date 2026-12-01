import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';

import type { FrontMcpConfigInput } from '@frontmcp/sdk';

type NextFunction = (error?: unknown) => void;

/** A Connect-style middleware, which `app.use()` takes on Nest's Express and Fastify platforms. */
export type FrontMcpMiddleware = (request: IncomingMessage, response: ServerResponse, next: NextFunction) => void;

const ROUTE_PARAMETER = /[:*(]/;

function normalizePath(path: string): string {
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === '/') start++;
  while (end > start && path[end - 1] === '/') end--;
  const segments = path.slice(start, end);
  return segments ? `/${segments}` : '';
}

/**
 * The path prefixes Nest hands to FrontMCP: `paths`, or by default `http.entryPath`, `/.well-known`, `/oauth` and the
 * literal start of each `http.routes` path. A prefix that would take every path of the Nest application throws.
 */
export function frontMcpPaths(server: FrontMcpConfigInput, paths?: readonly string[]): string[] {
  const entryPath = server.http?.entryPath ?? process.env['FRONTMCP_HTTP_ENTRY_PATH'] ?? '';
  const routePaths = (server.http?.routes ?? []).map((route) => route.path.split(ROUTE_PARAMETER)[0]);
  const prefixes = (paths ?? [entryPath, '/.well-known', '/oauth', ...routePaths]).map(normalizePath);
  if (prefixes.includes('')) {
    throw new Error(
      '@frontmcp/nestjs: a FrontMCP path of "/" would take every request of the Nest application. Set ' +
        "http.entryPath (for example '/mcp'), start each http.routes path with a literal segment, or list the " +
        'path prefixes FrontMCP answers in `paths`.',
    );
  }
  return prefixes;
}

/** Hands a request under one of `prefixes` to `listener`, untouched, and every other request to the next handler. */
export function createFrontMcpMiddleware(listener: RequestListener, prefixes: readonly string[]): FrontMcpMiddleware {
  return (request, response, next) => {
    const pathname = (request.url ?? '/').split('?')[0];
    const servedByFrontMcp = prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
    if (servedByFrontMcp) listener(request, response);
    else next();
  };
}
