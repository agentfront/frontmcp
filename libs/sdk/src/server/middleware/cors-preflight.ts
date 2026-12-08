// A CORS preflight: the host marks it with its `http.cors` options and passes it on, and the `http:request` flow
// answers it in its `answerPreflight` stage, where hooks see and change it (#1842).
import type { CorsOptions } from '../../common/types/options/http/interfaces';

export { corsPreflightOptions, markCorsPreflight } from './cors-preflight-mark';

const PREFLIGHT_METHODS = 'GET,HEAD,PUT,PATCH,POST,DELETE';
const DEFAULT_PREFLIGHT_MAX_AGE = 300;

/** The headers of the 204 that answers a CORS preflight, which a hook may change before `answerPreflight` sends it. */
export interface CorsPreflightAnswer {
  headers: Record<string, string>;
}

interface PreflightRequest {
  headers?: Record<string, string | string[] | undefined>;
}

function headerOf(request: PreflightRequest, name: string): string | undefined {
  const value = request.headers?.[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

/** The origin `options` allows for `requestOrigin`, as the `cors` package reads `origin`, else undefined. */
export async function allowedCorsOrigin(
  options: CorsOptions,
  requestOrigin: string | undefined,
): Promise<string | undefined> {
  const { origin } = options;
  const allowed: unknown =
    typeof origin === 'function'
      ? await new Promise((resolve, reject) =>
          origin(requestOrigin, (error, allow) => (error ? reject(error) : resolve(allow))),
        )
      : origin;
  if (typeof allowed === 'string') return allowed;
  if (Array.isArray(allowed))
    return requestOrigin !== undefined && allowed.includes(requestOrigin) ? requestOrigin : undefined;
  return allowed === true ? requestOrigin : undefined;
}

/**
 * The answer to a CORS preflight under `options`: 204, with the allowed origin, methods, requested headers and max age;
 * for an origin `options` refuses, 204 without them, which the browser takes as a refusal.
 */
export async function corsPreflightAnswer(
  options: CorsOptions,
  request: PreflightRequest,
): Promise<CorsPreflightAnswer> {
  const allowOrigin = await allowedCorsOrigin(options, headerOf(request, 'origin'));
  const vary = options.origin === '*' ? [] : ['Origin'];
  const headers: Record<string, string> = { 'Content-Length': '0' };
  if (allowOrigin) {
    headers['Access-Control-Allow-Origin'] = allowOrigin;
    if (options.credentials) headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = PREFLIGHT_METHODS;
    const requestedHeaders = headerOf(request, 'access-control-request-headers');
    if (requestedHeaders) headers['Access-Control-Allow-Headers'] = requestedHeaders;
    headers['Access-Control-Max-Age'] = String(options.maxAge ?? DEFAULT_PREFLIGHT_MAX_AGE);
    vary.push('Access-Control-Request-Headers');
  }
  if (vary.length > 0) headers['Vary'] = vary.join(', ');
  return { headers };
}
