const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/** `fetch` that follows redirects only within the URL's origin; any other redirect is returned unfollowed. */
export async function fetchWithinOrigin(
  url: string | URL,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const keepsMethod = method === 'GET' || method === 'HEAD';
  const request: RequestInit = { ...init, redirect: 'manual' };
  let target: string | URL = url;
  for (let hops = 0; ; hops++) {
    const response = await fetchImpl(target, request);
    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
    if (!location || hops === MAX_REDIRECTS) return response;
    if (!keepsMethod && response.status !== 307 && response.status !== 308) return response;
    const from = new URL(target);
    const next = URL.canParse(location, from) ? new URL(location, from) : undefined;
    if (!next || !isWithinOrigin(from, next)) return response;
    await response.body?.cancel().catch(() => undefined);
    target = next.href;
  }
}

/** True when `response` is a redirect, which {@link fetchWithinOrigin} returns only unfollowed. */
export function isRedirect(response: Response): boolean {
  return REDIRECT_STATUSES.has(response.status) || response.type === 'opaqueredirect';
}

/** Same origin, or its `https` form on default ports, and no other credentials in the URL. */
function isWithinOrigin(from: URL, to: URL): boolean {
  if ((to.username || to.password) && (to.username !== from.username || to.password !== from.password)) return false;
  if (from.origin === to.origin) return true;
  const upgrade = from.protocol === 'http:' && to.protocol === 'https:';
  return upgrade && from.hostname === to.hostname && from.port === '' && to.port === '';
}
