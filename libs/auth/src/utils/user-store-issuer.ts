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

/** Who signs a scope's users in: a transparent provider by its issuer, other auth by the app that declares it. */
function signInOf(auth: AuthOptionsInput | undefined, declaredBy: string): string | undefined {
  if (!auth || isPublicMode(auth)) return undefined;
  return isTransparentMode(auth) ? normalizeIssuer(auth.provider) : `auth-of:${declaredBy}`;
}

/**
 * The issuer the per-user stores (the credential vault, `this.credentials`, the secure store) keep this scope's own users
 * under: undefined, so they keep the bare subject as before, unless the server's scopes sign users in more than one way
 * and this scope's way is not the server's own auth.
 */
export function userStoreIssuerOf(
  layout: ServerSignInLayout | undefined,
  scopeId: string,
  scopeIssuer: string,
): string | undefined {
  if (!layout) return undefined;
  const serverSignIn = signInOf(layout.auth, '');
  const byScope = new Map<string, string | undefined>();
  for (const [id, auth] of layout.scopes) byScope.set(id, auth ? signInOf(auth, id) : serverSignIn);
  const own = byScope.get(scopeId);
  if (own === undefined || own === serverSignIn) return undefined;
  const signIns = new Set([...byScope.values()].filter((signIn) => signIn !== undefined));
  if (signIns.size < 2) return undefined;
  return own.startsWith('auth-of:') ? normalizeIssuer(scopeIssuer) : own;
}
