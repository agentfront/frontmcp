import { normalizeIssuer } from '../jwks/jwks.utils';
import { type AuthOptionsInput } from '../options/schema';
import { isPublicMode, isTransparentMode } from '../options/utils';

/** Which scopes of a server sign users in, and how. */
export interface ServerSignInLayout {
  /** The server's own auth. */
  auth?: AuthOptionsInput;
  /** Every scope by id, with the auth its app declares itself; undefined for a scope that uses the server's. */
  scopes: ReadonlyMap<string, AuthOptionsInput | undefined>;
}

/**
 * The issuer the per-user stores (the credential vault, `this.credentials`, the secure store) keep this scope's own users
 * under: the issuer of the scope's sign-in, a transparent provider's or else the scope's own; none where no one signs in.
 */
export function userStoreIssuerOf(
  layout: ServerSignInLayout | undefined,
  scopeId: string,
  scopeIssuer: string,
): string | undefined {
  if (!layout) return undefined;
  const auth = layout.scopes.get(scopeId) ?? layout.auth;
  if (!auth || isPublicMode(auth)) return undefined;
  return isTransparentMode(auth) ? normalizeIssuer(auth.provider) : normalizeIssuer(scopeIssuer);
}
