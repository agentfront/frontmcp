// The `aud` a client assertion must name (RFC 10070 §4): this server's issuer, from its configuration, never the request Host alone.

/** Loopback names in `Host` form, which local development reaches a server under. */
const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

/** What a token request tells the client assertion audience rule. */
export interface ClientAssertionAddress {
  /** The issuer this server's metadata publishes for the request: the pinned one, else the request's own. */
  requestIssuer: string;
  /** Whether `local.issuer`, `FRONTMCP_PUBLIC_URL` or `FRONTMCP_PUBLIC_HOST` pins the issuer. */
  issuerPinned: boolean;
  /** Whether DNS-rebinding protection checks the request Host against listed allowed hosts. */
  allowedHostsChecked: boolean;
  /** This server's issuer on each origin `auth.expectedAudience` names (local and remote mode). */
  audienceIssuers: readonly string[];
}

/** Where the token request was sent. */
export interface ClientAssertionEndpoint {
  /** The token endpoint path, e.g. `/oauth/token`. */
  tokenPath: string;
  /** The token endpoint as the authorization server metadata advertises it for the request. */
  requestEndpoint: string;
}

/**
 * The issuers an assertion may name: the published one when configuration or loopback vouches for it, else
 * expectedAudience's, with the published one when its host is one of theirs. Empty refuses every assertion.
 */
export function clientAssertionIssuers(address: ClientAssertionAddress): string[] {
  const { requestIssuer, audienceIssuers } = address;
  if (address.issuerPinned || address.allowedHostsChecked || isLoopbackUrl(requestIssuer)) return [requestIssuer];
  // Behind a proxy that ends TLS the published issuer can say http where expectedAudience says https
  const requestHost = parseUrl(requestIssuer)?.host;
  const isListedHost = requestHost !== undefined && audienceIssuers.some((url) => parseUrl(url)?.host === requestHost);
  return [...new Set([...(isListedHost ? [requestIssuer] : []), ...audienceIssuers])];
}

/** What the `aud` of a client assertion is compared with. */
export interface ClientAssertionAudiences {
  /** This server's issuer, the only value the `aud` may hold; several when it has several addresses. */
  audiences: string[];
  /** The token endpoint published beside that issuer and on its origin, which a listed client may name instead. */
  publishedTokenEndpoint?: string;
  /** Every spelling of this server's token endpoint, to tell an assertion for one apart in the log. */
  tokenEndpoints: string[];
}

/** The issuers an assertion sent to `endpoint` may name, and the token endpoint a listed client may name instead. */
export function clientAssertionAudiences(
  address: ClientAssertionAddress,
  { tokenPath, requestEndpoint }: ClientAssertionEndpoint,
): ClientAssertionAudiences {
  const audiences = clientAssertionIssuers(address);
  const issuerOrigins = audiences.flatMap((issuer) => parseUrl(issuer)?.origin ?? []);
  const isPublishedForIssuer =
    audiences.includes(address.requestIssuer) &&
    parseUrl(requestEndpoint)?.origin === parseUrl(address.requestIssuer)?.origin;
  return {
    audiences,
    ...(isPublishedForIssuer && { publishedTokenEndpoint: requestEndpoint }),
    tokenEndpoints: [...new Set([...issuerOrigins.map((origin) => `${origin}${tokenPath}`), requestEndpoint])],
  };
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
