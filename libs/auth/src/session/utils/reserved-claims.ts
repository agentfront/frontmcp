import { PRINCIPAL_KIND_CLAIMS } from './principal';

/**
 * The claims of a local `authenticate()` verifier to put in the token FrontMCP issues: those in
 * {@link PRINCIPAL_KIND_CLAIMS} are dropped, so the principal comes only from claims FrontMCP sets (BC2-007).
 */
export function reservePrincipalClaims(claims: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(claims).filter(([key]) => !PRINCIPAL_KIND_CLAIMS.has(key)));
}
