// `http.cors` on the built-in host, answered as the `cors` package answers it on the Express host (#1582).
import type { CorsOptions } from '../../../common';
import type { NativeResponse, RequestHandler } from './router';

const PREFLIGHT_METHODS = 'GET,HEAD,PUT,PATCH,POST,DELETE';
const DEFAULT_PREFLIGHT_MAX_AGE = 300;

type StaticOrigin = Exclude<CorsOptions['origin'], (...args: never[]) => void>;
type OriginResolver = (
  requestOrigin: string | undefined,
  done: (error: Error | null, allowed?: StaticOrigin) => void,
) => void;

function appendVary(res: NativeResponse, field: string): void {
  const current = String(res.getHeader('Vary') ?? '');
  const fields = current.split(',').map((existing) => existing.trim().toLowerCase());
  if (fields.includes('*') || fields.includes(field.toLowerCase())) return;
  res.setHeader('Vary', current ? `${current}, ${field}` : field);
}

function allowedOrigin(origin: StaticOrigin, requestOrigin: string | undefined): string | undefined {
  if (origin === '*') return '*';
  if (typeof origin === 'string') return origin;
  const allowed = Array.isArray(origin) ? origin.includes(requestOrigin ?? '') : origin;
  return allowed ? requestOrigin : undefined;
}

function applyCors(
  origin: StaticOrigin,
  options: CorsOptions,
  req: Parameters<RequestHandler>[0],
  res: NativeResponse,
): boolean {
  const allowOrigin = allowedOrigin(origin, req.headers.origin);
  if (allowOrigin) res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  if (origin !== '*') appendVary(res, 'Origin');
  if (options.credentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (req.method !== 'OPTIONS') return false;

  res.setHeader('Access-Control-Allow-Methods', PREFLIGHT_METHODS);
  appendVary(res, 'Access-Control-Request-Headers');
  const requestedHeaders = req.headers['access-control-request-headers'];
  if (requestedHeaders) res.setHeader('Access-Control-Allow-Headers', requestedHeaders);
  res.setHeader('Access-Control-Max-Age', String(options.maxAge ?? DEFAULT_PREFLIGHT_MAX_AGE));
  res.statusCode = 204;
  res.setHeader('Content-Length', '0');
  res.end();
  return true;
}

/** CORS headers, and the preflight answered with 204, for every path but `publicPaths`. */
export function corsMiddleware(options: CorsOptions, publicPaths: ReadonlySet<string>): RequestHandler {
  return (req, res, next) => {
    if (publicPaths.has(req.path)) return next();
    const configured = options.origin;
    const resolveOrigin: OriginResolver =
      typeof configured === 'function' ? configured : (_requestOrigin, done) => done(null, configured);
    resolveOrigin(req.headers.origin, (error, allowed) => {
      if (error || !allowed) return next(error ?? undefined);
      if (!applyCors(allowed, options, req, res)) next();
    });
  };
}
