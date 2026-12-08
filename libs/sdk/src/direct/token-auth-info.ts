import { isAnonymousSubject, isStaticMode, type AuthOptions } from '@frontmcp/auth';

import { DirectPublicAuth } from '../auth/direct-public-auth';
import {
  authInfoFromAuthorization,
  normalizeEntryPrefix,
  normalizeScopeBase,
  type Authorization,
  type AuthorizationAuthInfo,
} from '../common';
import { PublicMcpError, SessionVerificationFailedError, UnauthorizedError } from '../errors';
import type { Scope } from '../scope/scope.instance';

/**
 * The caller `token` names, verified by `session:verify` as a Bearer token sent to `localhost`; empty when it names
 * none. A server without `auth` verifies no token (it has no session flows and no key), so the token names no caller: the
 * caller is anonymous unless `session.user` names one.
 */
export async function authInfoForToken(scope: Scope, token: string): Promise<Partial<AuthorizationAuthInfo>> {
  if (scope.auth instanceof DirectPublicAuth) return {};
  const authorization = await verifyTokenAsLocalRequest(scope, token);
  if (isAnonymousSubject(authorization.user.sub)) return {};
  return authInfoFromAuthorization(authorization);
}

/**
 * Verify `token` as `session:verify` verifies the token of a request to `localhost`, sent as a Bearer token, or in the
 * header and scheme static mode reads: the server's auth mode decides, exactly as over HTTP.
 *
 * @throws UnauthorizedError when the auth refuses the token, PublicMcpError when it lacks the required scopes
 */
export async function verifyTokenAsLocalRequest(scope: Scope, token: string): Promise<Authorization> {
  const mcpPath = `${normalizeEntryPrefix(scope.entryPath)}${normalizeScopeBase(scope.routeBase)}` || '/';
  const request = {
    method: 'POST',
    path: mcpPath,
    url: mcpPath,
    headers: { host: 'localhost', ...credentialHeader(scope.auth?.options as AuthOptions | undefined, token) },
    query: {},
  };
  const verified = await scope.runFlow('session:verify', { request, sessionless: true });
  if (!verified) throw new SessionVerificationFailedError();
  if (verified.kind === 'unauthorized') {
    throw new UnauthorizedError("The server's auth did not accept the auth token", verified.prmMetadataHeader);
  }
  if (verified.kind === 'forbidden') {
    throw new PublicMcpError('The auth token lacks the scopes the server requires', 'INSUFFICIENT_SCOPE', 403);
  }
  return verified.authorization;
}

function credentialHeader(options: AuthOptions | undefined, token: string): Record<string, string> {
  if (!options || !isStaticMode(options)) return { authorization: `Bearer ${token}` };
  const scheme = options.scheme ?? 'Bearer';
  return { [(options.header ?? 'authorization').toLowerCase()]: scheme ? `${scheme} ${token}` : token };
}
