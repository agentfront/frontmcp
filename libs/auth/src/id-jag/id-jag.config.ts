import { isLoopbackRedirectUri } from '../utils/redirect-uri.utils';

/** HTTPS, or HTTP to a loopback host (a local identity provider): where an issuer's keys or token endpoint may be. */
export function isSecureIdJagUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || (protocol === 'http:' && isLoopbackRedirectUri(url));
  } catch {
    return false;
  }
}
