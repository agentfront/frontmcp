import { normalizeIssuer } from '@frontmcp/auth/schemas';

import { normalizeApp } from '../app/app.utils';
import { isPublicMode, isTransparentMode, type AppType, type AuthOptionsInput } from '../common';

/** The parts of the server's configuration that say which scopes sign users in, and how. */
export interface ServerAuthLayout {
  auth?: AuthOptionsInput;
  apps: readonly AppType[];
  splitByApp?: boolean;
}

/** Who signs a scope's users in: a transparent provider by its issuer, other auth by the app that declares it. */
function signInOf(auth: AuthOptionsInput | undefined, declaredBy: string): string | undefined {
  if (!auth || isPublicMode(auth)) return undefined;
  return isTransparentMode(auth) ? normalizeIssuer(auth.provider) : `auth-of:${declaredBy}`;
}

/** The sign-in of every scope of the server, by scope id. */
function signInsByScope(server: ServerAuthLayout): Map<string, string | undefined> {
  const serverSignIn = signInOf(server.auth, '');
  const byScope = new Map<string, string | undefined>();
  for (const raw of server.apps) {
    const app = normalizeApp(raw).metadata;
    if (server.splitByApp !== true && app.standalone === false) continue;
    const id = app.id ?? app.name;
    byScope.set(id, app.auth ? signInOf(app.auth as AuthOptionsInput, id) : serverSignIn);
  }
  if (server.splitByApp !== true) byScope.set('root', serverSignIn);
  return byScope;
}

/**
 * The issuer the per-user stores (the credential vault, `this.credentials`, the secure store) keep this scope's own users
 * under: undefined, so they keep the bare subject as before, unless the server's scopes sign users in more than one way
 * and this scope's way is not the server's own auth.
 */
export function userStoreIssuerOf(
  server: ServerAuthLayout | undefined,
  scopeId: string,
  scopeIssuer: string,
): string | undefined {
  if (!server) return undefined;
  const byScope = signInsByScope(server);
  const own = byScope.get(scopeId);
  if (own === undefined || own === signInOf(server.auth, '')) return undefined;
  const signIns = new Set([...byScope.values()].filter((signIn) => signIn !== undefined));
  if (signIns.size < 2) return undefined;
  return own.startsWith('auth-of:') ? normalizeIssuer(scopeIssuer) : own;
}
