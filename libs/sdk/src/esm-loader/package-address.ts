import { isLoopbackRedirectUri } from '@frontmcp/auth';
import { getRuntimeContext, isProduction } from '@frontmcp/utils';

import { InternalMcpError } from '../errors/mcp.error';
import { isRedirect } from '../utils/same-origin-fetch.utils';

/** As many as `fetch` follows. */
const MAX_REDIRECTS = 20;

/** In production the code of a package, and its loader's token, travel over https, or over http on a loopback address. */
export function assertPackageAddress(address: string, name: string): void {
  if (!isProduction() || !URL.canParse(address) || isLoopbackRedirectUri(address)) return;
  const { protocol, origin } = new URL(address);
  if (protocol === 'http:') {
    throw new InternalMcpError(
      `${name} is ${origin}: a package is loaded over https in production, and over http only from a loopback address`,
      'PACKAGE_LOADER_NOT_HTTPS',
    );
  }
}

/**
 * `fetch` for the versions and the code of a package. In production it checks the address of each redirect before it
 * follows it. A browser follows redirects itself.
 */
export async function fetchPackage(
  url: string,
  init: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Response> {
  if (!isProduction() || getRuntimeContext().runtime === 'browser') return fetch(url, init);
  const headers = new Headers(init.headers);
  let target = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(target.href, { ...init, headers, redirect: 'manual' });
    const location = isRedirect(response) ? response.headers.get('location') : null;
    if (location === null) return response;
    await response.body?.cancel().catch(() => undefined);
    const next = new URL(location, target);
    assertPackageAddress(next.href, `The address ${target.origin} redirects to`);
    if (next.origin !== target.origin) headers.delete('authorization');
    target = next;
  }
  throw new TypeError(`more than ${MAX_REDIRECTS} redirects`);
}
