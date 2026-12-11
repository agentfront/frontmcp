// file: libs/sdk/src/front-mcp/server-address.check.ts

import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { type FrontMcpServer, type ScopeEntry } from '../common';
import { isOrchestratedMode } from '../common/types/options/auth';
import { type FrontMcpServerInstance } from '../server/server.instance';

export const ADDRESS_FROM_REQUEST_HOST_WARNING =
  'Auth issues tokens on a listener that accepts any Host from the network, and no server address is configured, ' +
  'so its address is taken from each request. Set FRONTMCP_PUBLIC_URL to the URL ' +
  'clients use (or auth.local.issuer, auth.expectedAudience, or security.dnsRebindingProtection.allowedHosts / ' +
  'FRONTMCP_ALLOWED_HOSTS). 2.0 refuses to start without one.';

/** Whether local or remote mode serves on a listener that accepts any Host from the network with no configured address. */
export function addressFollowsRequestHost(server: FrontMcpServer, scopes: readonly ScopeEntry[]): boolean {
  if (!(server as Partial<FrontMcpServerInstance>).acceptsAnyHostFromNetwork?.()) return false;
  return scopes.some((scope) => {
    const auth = scope.auth as Partial<LocalPrimaryAuth> | undefined;
    return !!auth?.options && isOrchestratedMode(auth.options) && auth.addressFollowsRequest?.() === true;
  });
}
