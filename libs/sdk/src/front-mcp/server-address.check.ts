// file: libs/sdk/src/front-mcp/server-address.check.ts

import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { type FrontMcpServer, type ScopeEntry } from '../common';
import { isOrchestratedMode } from '../common/types/options/auth';
import { ServerAddressRequiredError } from '../errors';
import { type FrontMcpServerInstance } from '../server/server.instance';

/** Whether local or remote mode serves on a listener that accepts any Host from the network with no configured address. */
export function addressFollowsRequestHost(server: FrontMcpServer, scopes: readonly ScopeEntry[]): boolean {
  if (!(server as Partial<FrontMcpServerInstance>).acceptsAnyHostFromNetwork?.()) return false;
  return scopes.some((scope) => {
    const auth = scope.auth as Partial<LocalPrimaryAuth> | undefined;
    return !!auth?.options && isOrchestratedMode(auth.options) && auth.addressFollowsRequest?.() === true;
  });
}

/** Refuse to start local or remote mode on such a listener (BC2-170). */
export function checkServerAddress(server: FrontMcpServer, scopes: readonly ScopeEntry[]): void {
  if (addressFollowsRequestHost(server, scopes)) throw new ServerAddressRequiredError();
}
