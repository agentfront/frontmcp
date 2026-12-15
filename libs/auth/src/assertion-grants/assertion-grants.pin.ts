// The startup rule of every assertion grant: the server knows its own address before an assertion's `aud` names it.
import { AuthInternalError } from '../errors/auth-internal.error';
import { isLoopbackRedirectUri } from '../utils/redirect-uri.utils';

/** What a server with `auth.assertionGrants` knows of its own address at startup. */
export interface AssertionGrantAddress {
  /** Whether `local.issuer`, `FRONTMCP_PUBLIC_URL` or `FRONTMCP_PUBLIC_HOST` pins the issuer. */
  issuerPinned: boolean;
  /** `http.security.dnsRebindingProtection.allowedHosts`, else `FRONTMCP_ALLOWED_HOSTS`. */
  allowedHosts: readonly string[] | undefined;
  /** The issuer the server names without a request. */
  issuer: string;
  /** Whether `NODE_ENV` is `production`. */
  production: boolean;
}

/** Whether a server with assertion grants may start: a pinned issuer, allowed hosts, or a loopback issuer outside production. */
export function isAssertionGrantAddressPinned(address: AssertionGrantAddress): boolean {
  if (address.issuerPinned || (address.allowedHosts?.length ?? 0) > 0) return true;
  return !address.production && isLoopbackRedirectUri(address.issuer);
}

/** What a token request tells the address rule. */
export interface AssertionGrantRequestAddress {
  /** Whether `local.issuer`, `FRONTMCP_PUBLIC_URL` or `FRONTMCP_PUBLIC_HOST` pins the issuer. */
  issuerPinned: boolean;
  /** The issuer this server names for the request: the pinned one, else the request's own. */
  requestIssuer: string;
  /** `http.security.dnsRebindingProtection.allowedHosts`, else `FRONTMCP_ALLOWED_HOSTS`. */
  allowedHosts: readonly string[] | undefined;
  /** Whether the request's Host is one of `allowedHosts`. */
  requestHostListed: boolean;
  /** Whether `NODE_ENV` is `production`. */
  production: boolean;
}

/** The one address an assertion's `aud` must name for a request, and the issued token's audience; undefined refuses it. */
export function assertionGrantAudience(address: AssertionGrantRequestAddress): string | undefined {
  if (address.issuerPinned) return address.requestIssuer;
  if ((address.allowedHosts?.length ?? 0) > 0) {
    return address.requestHostListed ? address.requestIssuer : undefined;
  }
  return !address.production && isLoopbackRedirectUri(address.requestIssuer) ? address.requestIssuer : undefined;
}

/** Thrown at startup when a server with `auth.assertionGrants` has no pinned issuer and no allowed hosts. */
export class AssertionGrantIssuerNotPinnedError extends AuthInternalError {
  constructor() {
    super(
      'auth.assertionGrants needs the address an assertion names in aud: set FRONTMCP_PUBLIC_URL (or local.issuer, ' +
        'or FRONTMCP_PUBLIC_HOST), or list the hosts this server answers to in ' +
        'http.security.dnsRebindingProtection.allowedHosts (or FRONTMCP_ALLOWED_HOSTS)',
      'ASSERTION_GRANT_ISSUER_NOT_PINNED',
    );
  }
}
