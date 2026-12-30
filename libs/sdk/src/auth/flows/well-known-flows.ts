import type { ScopeEntry, ServerRequest } from '../../common';
import { makeWellKnownPaths } from '../../common/utils/path.utils';
import { deferredFlow } from '../../flows/deferred-flow';

/** The matcher of a `/.well-known/<document>` route, under the scope's entry path and route base. */
const wellKnown =
  (document: string) =>
  async (request: ServerRequest, scope: ScopeEntry): Promise<boolean> =>
    makeWellKnownPaths(document, scope.entryPath, scope.routeBase).has(request.path);

const AUTHORIZATION_SERVER = 'oauth-authorization-server';
const AUTHORIZATION_SERVER_PATH = `/.well-known/${AUTHORIZATION_SERVER}`;

/**
 * Whether `request` asks for the authorization server metadata: under the scope's own paths, or where the issuer the
 * server names leads a client (RFC 8414 section 3.1), which `local.issuer` can put outside the entry path. An app with
 * its own sign-in answers under its path only, since the path picks the app.
 */
export async function asksForAuthorizationServer(request: ServerRequest, scope: ScopeEntry): Promise<boolean> {
  if (await wellKnown(AUTHORIZATION_SERVER)(request, scope)) return true;
  if (scope.routeBase || !request.path.startsWith(AUTHORIZATION_SERVER_PATH)) return false;
  const issuer = (scope.auth as { issuerFor?: (request: ServerRequest) => string } | undefined)?.issuerFor?.(request);
  if (issuer === undefined || !URL.canParse(issuer)) return false;
  const { pathname } = new URL(issuer);
  return request.path === `${AUTHORIZATION_SERVER_PATH}${pathname === '/' ? '' : pathname}`;
}

/**
 * The discovery documents of a server with auth, each registered by name and route and loaded with its first request
 * (#948): a server that is never asked for one doesn't build it.
 */
export const wellKnownPrmFlow = deferredFlow(
  {
    name: 'well-known.oauth-protected-resource',
    middleware: { method: 'GET', canActivate: [wellKnown('oauth-protected-resource')] },
  },
  () => import('./well-known.prm.flow.js').then((flow) => flow.WellKnownPrmFlow),
);

export const wellKnownAsFlow = deferredFlow(
  {
    name: 'well-known.oauth-authorization-server',
    middleware: { method: 'GET', canActivate: [asksForAuthorizationServer] },
  },
  () => import('./well-known.oauth-authorization-server.flow.js').then((flow) => flow.WellKnownAsFlow),
);

export const wellKnownJwksFlow = deferredFlow(
  { name: 'well-known.jwks', middleware: { method: 'GET', canActivate: [wellKnown('jwks.json')] } },
  () => import('./well-known.jwks.flow.js').then((flow) => flow.WellKnownJwksFlow),
);
