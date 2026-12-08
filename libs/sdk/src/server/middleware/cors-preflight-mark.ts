// How a host hands a CORS preflight to the `http:request` flow: a mark on the request, which every flow reads (#1842).
import type { CorsOptions } from '../../common/types/options/http/interfaces';

const CORS_PREFLIGHT = Symbol.for('frontmcp.corsPreflight');

type MarkedRequest = { [CORS_PREFLIGHT]?: CorsOptions };

/** Mark an `OPTIONS` request as a CORS preflight under the host's `options`, for the `http:request` flow to answer. */
export function markCorsPreflight(request: object, options: CorsOptions): void {
  (request as MarkedRequest)[CORS_PREFLIGHT] = options;
}

/** The CORS options a host marked a preflight with, else undefined. */
export function corsPreflightOptions(request: object): CorsOptions | undefined {
  return (request as MarkedRequest)[CORS_PREFLIGHT];
}
