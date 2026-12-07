import type { ScopeEntry, ServerRequest } from '../../common';
import { makeWellKnownPaths } from '../../common/utils/path.utils';
import { deferredFlow } from '../../flows/deferred-flow';

/** The matcher of a `/.well-known/<document>` route, under the scope's entry path and route base. */
const wellKnown =
  (document: string) =>
  async (request: ServerRequest, scope: ScopeEntry): Promise<boolean> =>
    makeWellKnownPaths(document, scope.entryPath, scope.routeBase).has(request.path);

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
    middleware: { method: 'GET', canActivate: [wellKnown('oauth-authorization-server')] },
  },
  () => import('./well-known.oauth-authorization-server.flow.js').then((flow) => flow.WellKnownAsFlow),
);

export const wellKnownJwksFlow = deferredFlow(
  { name: 'well-known.jwks', middleware: { method: 'GET', canActivate: [wellKnown('jwks.json')] } },
  () => import('./well-known.jwks.flow.js').then((flow) => flow.WellKnownJwksFlow),
);
