// file: libs/sdk/src/front-mcp/server-address.check.ts

import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { CLIENT_ASSERTION_FROM_REQUEST_HOST_WARNING } from '../auth/request-host-checks';
import { type FrontMcpServer, type ScopeEntry } from '../common';
import { isOrchestratedMode } from '../common/types/options/auth';
import { type FrontMcpServerInstance } from '../server/server.instance';

export const ADDRESS_FROM_REQUEST_HOST_WARNING =
  'Auth issues tokens on a listener that accepts any Host from the network, and no server address is configured, ' +
  'so its address is taken from each request. Set FRONTMCP_PUBLIC_URL to the URL ' +
  'clients use (or auth.local.issuer, auth.expectedAudience, or security.dnsRebindingProtection.allowedHosts / ' +
  'FRONTMCP_ALLOWED_HOSTS). 2.0 refuses to start without one.';

export { CLIENT_ASSERTION_FROM_REQUEST_HOST_WARNING };

/** Whether local or remote mode serves on a listener that accepts any Host from the network with no configured address. */
export function addressFollowsRequestHost(server: FrontMcpServer, scopes: readonly ScopeEntry[]): boolean {
  if (!acceptsAnyHostFromNetwork(server)) return false;
  return scopes.some((scope) => orchestratedAuthOf(scope)?.addressFollowsRequest?.() === true);
}

/**
 * Whether a local or remote scope takes client assertions for the address the request names: it has no configured
 * address and `future.strictRequestHost` is off. `server` is the listener `start()` opens, which must accept any Host
 * from the network; a handler a platform calls (`server` undefined) accepts any Host it is given.
 */
export function clientAssertionsFollowRequestHost(
  server: FrontMcpServer | undefined,
  scopes: readonly ScopeEntry[],
): boolean {
  if (server && !acceptsAnyHostFromNetwork(server)) return false;
  return scopes.some((scope) => {
    const auth = orchestratedAuthOf(scope);
    return auth?.addressFollowsRequest?.() === true && auth.strictRequestHost !== true;
  });
}

function acceptsAnyHostFromNetwork(server: FrontMcpServer): boolean {
  return (server as Partial<FrontMcpServerInstance>).acceptsAnyHostFromNetwork?.() === true;
}

/** The scope's auth when it runs in local or remote mode. */
function orchestratedAuthOf(scope: ScopeEntry): Partial<LocalPrimaryAuth> | undefined {
  const auth = scope.auth as Partial<LocalPrimaryAuth> | undefined;
  return auth?.options && isOrchestratedMode(auth.options) ? auth : undefined;
}
