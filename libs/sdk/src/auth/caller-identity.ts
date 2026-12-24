/**
 * The parts of a verified caller that later work needs besides the claims, to run as that caller without its token.
 */
import {
  detectPrincipal,
  isAuthPrincipal,
  isTransparentMode,
  normalizeIssuer,
  type AuthPrincipal,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

/** The options and the issuer of a server's auth, as far as {@link transparentPrincipalIssuer} reads them. */
export interface IssuerSource {
  options?: Parameters<typeof isTransparentMode>[0];
  issuer?: string;
}

/**
 * The issuer that qualifies a caller in transparent mode: the token's `iss`, trailing slash aside, when it is not the
 * provider's own (`providerConfig.additionalIssuers`). Undefined for the provider's callers and in every other mode.
 */
export function transparentPrincipalIssuer(auth: IssuerSource, tokenIssuer: string | undefined): string | undefined {
  if (!auth.options || !isTransparentMode(auth.options)) return undefined;
  const issuer = normalizeIssuer(tokenIssuer);
  return issuer === normalizeIssuer(auth.issuer) ? undefined : issuer;
}

/**
 * The principal the server decided for a caller, when it is not the one the claims alone name: a `principal` resolver
 * changed it, or the token is a static key.
 */
export function decidedPrincipalOf(
  authInfo: Partial<AuthInfo>,
  claims: Readonly<Record<string, unknown>>,
): AuthPrincipal | undefined {
  const principal = authInfo.extra?.['principal'];
  if (!isAuthPrincipal(principal)) return undefined;
  return JSON.stringify(principal) === JSON.stringify(detectPrincipal(claims)) ? undefined : principal;
}

/** The issuer session verification qualified a caller's subject with (`extra.principalIssuer`), if any. */
export function principalIssuerOf(authInfo: Partial<AuthInfo>): string | undefined {
  const issuer = authInfo.extra?.['principalIssuer'];
  return typeof issuer === 'string' ? issuer : undefined;
}
