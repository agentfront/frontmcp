import {
  ENTERPRISE_MANAGED_AUTHORIZATION_EXTENSION_ID,
  OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID,
  type AuthExtensionId,
} from '@frontmcp/protocol';

import type { FrontMcpAuth, ScopeEntry, ServerRequest } from '../common';
import { runningHttpRequest } from '../context/frontmcp-context-storage';
import type { LocalPrimaryAuth } from './instances/instance.local-primary-auth';

/** What {@link announcedAuthExtensions} asks of the server's auth; public and transparent mode have none of it. */
type GrantRedeemer = Partial<Pick<LocalPrimaryAuth, 'grantsRedeemedFor'>>;

/**
 * The sign-in extensions this server announces to `request`: those whose grant its own authorization server redeems at
 * the address the request came to. The authorization server metadata, `server/discover` and `initialize` all ask here.
 */
export function announcedAuthExtensions(
  auth: FrontMcpAuth | undefined,
  request: ServerRequest | undefined,
): AuthExtensionId[] {
  const redeemed = request && (auth as GrantRedeemer | undefined)?.grantsRedeemedFor?.(request);
  if (!redeemed) return [];
  return [
    ...(redeemed.clientCredentials ? [OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID] : []),
    ...(redeemed.idJag ? [ENTERPRISE_MANAGED_AUTHORIZATION_EXTENSION_ID] : []),
  ];
}

/** `capabilities.extensions` for {@link announcedAuthExtensions} of the running HTTP request; empty on stdio and in process. */
export function authExtensionCapabilities(scope: Pick<ScopeEntry, 'auth'>): Record<string, Record<string, never>> {
  const announced = announcedAuthExtensions(scope.auth, runningHttpRequest());
  return Object.fromEntries(announced.map((extensionId) => [extensionId, {}]));
}
