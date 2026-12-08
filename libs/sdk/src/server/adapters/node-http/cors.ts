// `http.cors` on the built-in host, answered as the `cors` package answers it on the Express host (#1582). A preflight
// is passed on to the `http:request` flow, which answers it (#1842).
import type { CorsOptions } from '../../../common';
import { markCorsPreflight } from '../../middleware/cors-preflight-mark';
import type { NativeResponse, RequestHandler } from './router';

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
  requestOrigin: string | undefined,
  res: NativeResponse,
): void {
  const allowOrigin = allowedOrigin(origin, requestOrigin);
  if (allowOrigin) res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  if (origin !== '*') appendVary(res, 'Origin');
  if (options.credentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
}

/** CORS headers for every path but `publicPaths`; a preflight is marked and passed on, for the flow to answer. */
export function corsMiddleware(options: CorsOptions, publicPaths: ReadonlySet<string>): RequestHandler {
  return (req, res, next) => {
    if (publicPaths.has(req.path)) return next();
    if (req.method === 'OPTIONS') {
      markCorsPreflight(req, options);
      return next();
    }
    const configured = options.origin;
    const resolveOrigin: OriginResolver =
      typeof configured === 'function' ? configured : (_requestOrigin, done) => done(null, configured);
    resolveOrigin(req.headers.origin, (error, allowed) => {
      if (error || !allowed) return next(error ?? undefined);
      applyCors(allowed, options, req.headers.origin, res);
      next();
    });
  };
}
