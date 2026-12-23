import { normalizeIssuer } from '../jwks/jwks.utils';
import { type AuthOptionsInput } from '../options/schema';
import { isPublicMode, isStaticMode, isTransparentMode } from '../options/utils';

/** Which scopes of a server sign users in, and how. */
export interface ServerSignInLayout {
  /** The server's own auth. */
  auth?: AuthOptionsInput;
  /**
   * Every scope by its app's id, or by `undefined` for the server's own scope, which no app id names; with the auth its
   * app declares itself, or undefined for a scope that uses the server's.
   */
  scopes: ReadonlyMap<string | undefined, AuthOptionsInput | undefined>;
}

/**
 * The issuer the per-user stores (the credential vault, `this.credentials`, the secure store) keep this scope's own users
 * under: the issuer of the scope's sign-in, a transparent provider's or else the scope's own; none where no one signs in.
 */
export function userStoreIssuerOf(
  layout: ServerSignInLayout | undefined,
  scopeId: string | undefined,
  scopeIssuer: string,
): string | undefined {
  if (!layout) return undefined;
  const auth = layout.scopes.get(scopeId) ?? layout.auth;
  if (!auth || isPublicMode(auth)) return undefined;
  return isTransparentMode(auth) ? normalizeIssuer(auth.provider) : normalizeIssuer(scopeIssuer);
}

/**
 * What names the users of a scope: a transparent provider, or the server whose auth runs the sign-in (the app that
 * declares it, or the server's own). None where no one signs in, nor in static mode, whose subjects are made from the
 * keys themselves and mean the same in every scope.
 */
function signInOf(layout: ServerSignInLayout, scopeId: string | undefined): string | undefined {
  const declared = layout.scopes.get(scopeId);
  const auth = declared ?? layout.auth;
  if (!auth || isPublicMode(auth) || isStaticMode(auth)) return undefined;
  if (isTransparentMode(auth)) return `provider ${normalizeIssuer(auth.provider)}`;
  return declared ? `app ${scopeId}` : 'server';
}

/**
 * The issuer that qualifies this scope's own users ({@link userStoreIssuerOf}) in what the scopes of a server keep per
 * caller, when they sign users in in more than one way: the same subject may then be another person at another scope.
 * Undefined on a server with one sign-in, whose users are known by their subject alone.
 */
export function signInIssuerOf(
  layout: ServerSignInLayout | undefined,
  scopeId: string | undefined,
  scopeIssuer: string,
): string | undefined {
  if (!layout || signInOf(layout, scopeId) === undefined) return undefined;
  const signIns = new Set([...layout.scopes.keys()].map((id) => signInOf(layout, id)));
  signIns.delete(undefined);
  return signIns.size > 1 ? userStoreIssuerOf(layout, scopeId, scopeIssuer) : undefined;
}
