import { isProduction } from '@frontmcp/utils';

import { isLoopbackRedirectUri } from './redirect-uri.utils';

/**
 * Why a sign-in, a token or a client secret is not sent to `url`, or undefined: in production the address of a provider
 * must be https, or http on a loopback host.
 */
export function providerAddressProblem(url: string, production: boolean = isProduction()): string | undefined {
  if (!production || /^https:\/\//i.test(url) || isLoopbackRedirectUri(url)) return undefined;
  return 'must be an https URL in production; only a loopback address may use http';
}
