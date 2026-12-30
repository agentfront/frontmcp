import { userStoreIssuerOf as layoutUserStoreIssuerOf, type ServerSignInLayout } from '@frontmcp/auth/schemas';

import { normalizeApp } from '../app/app.utils';
import { ScopeKind, type AppType, type AuthOptionsInput, type ScopeRecord } from '../common';

/** The parts of the server's configuration that say which scopes sign users in, and how. */
export interface ServerAuthLayout {
  auth?: AuthOptionsInput;
  apps: readonly AppType[];
  splitByApp?: boolean;
}

/** Every scope of the server by id, with the auth its app declares itself. */
function signInLayoutOf(server: ServerAuthLayout): ServerSignInLayout {
  const scopes = new Map<string, AuthOptionsInput | undefined>();
  for (const raw of server.apps) {
    const app = normalizeApp(raw).metadata;
    if (server.splitByApp !== true && app.standalone === false) continue;
    scopes.set(app.id ?? app.name, app.auth as AuthOptionsInput | undefined);
  }
  if (server.splitByApp !== true) scopes.set('root', undefined);
  return { auth: server.auth, scopes };
}

/** The id of the app a scope is the own endpoint of, or undefined for the server's own scope. */
export function layoutScopeOf(scope: { id: string; record?: Pick<ScopeRecord, 'kind'> }): string | undefined {
  return scope.record?.kind === ScopeKind.MULTI_APP ? undefined : scope.id;
}

/** The issuer the per-user stores keep this scope's own users under, by the server's apps (see `@frontmcp/auth`). */
export function userStoreIssuerOf(
  server: ServerAuthLayout | undefined,
  scopeId: string,
  scopeIssuer: string,
): string | undefined {
  return server ? layoutUserStoreIssuerOf(signInLayoutOf(server), scopeId, scopeIssuer) : undefined;
}
