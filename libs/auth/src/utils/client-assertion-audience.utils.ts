// The `aud` a client assertion may name (RFC 7523 §3): from the server's configuration, never the request Host alone.

/** Loopback names in `Host` form, which local development reaches a server under. */
const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

/** What a token request tells the client assertion audience rule. */
export interface ClientAssertionAddress {
  /** The issuer this server names for the request: the pinned one, else the request's own. */
  requestIssuer: string;
  /** Whether configuration names this server's address (issuer, public URL or host, expectedAudience, allowed hosts). */
  addressConfigured: boolean;
}

/** Where the token request was sent. */
export interface ClientAssertionEndpoint {
  /** The token endpoint path, e.g. `/oauth/token`. */
  tokenPath: string;
  /** The token endpoint as the authorization server metadata advertises it for the request. */
  requestEndpoint: string;
}

/** The issuers an assertion may name: the request's when configuration or a loopback address vouches for it. */
export function clientAssertionIssuers(address: ClientAssertionAddress): string[] {
  return address.addressConfigured || isLoopbackUrl(address.requestIssuer) ? [address.requestIssuer] : [];
}

/** Each issuer, its origin's token endpoint, and the request's token endpoint on that host; empty refuses them all. */
export function clientAssertionAudiences(address: ClientAssertionAddress, endpoint: ClientAssertionEndpoint): string[] {
  const audiences = new Set<string>();
  const requestHost = parseUrl(endpoint.requestEndpoint)?.host;
  for (const issuer of clientAssertionIssuers(address)) {
    const issuerUrl = parseUrl(issuer);
    if (issuerUrl) audiences.add(`${issuerUrl.origin}${endpoint.tokenPath}`);
    audiences.add(issuer);
    if (issuerUrl && requestHost === issuerUrl.host) audiences.add(endpoint.requestEndpoint);
  }
  return [...audiences];
}

/** Whether `value` is a URL on a loopback name. */
function isLoopbackUrl(value: string): boolean {
  const host = parseUrl(value)?.hostname;
  return host !== undefined && LOOPBACK_HOSTNAMES.includes(host);
}

/** A URL, or undefined when the value is not one. */
function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
