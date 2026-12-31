import {
  ENTERPRISE_MANAGED_AUTHORIZATION_EXTENSION_ID,
  OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID,
  type AuthExtensionId,
} from '@frontmcp/protocol';

import type { McpRemoteAuthConfig } from './mcp-client.types';

/** The MCP extensions with which the client of a remote app signs in there, by the app's `remoteAuth`. */
export function signInExtensionsOf(auth: McpRemoteAuthConfig | undefined): AuthExtensionId[] {
  if (auth?.mode === 'enterprise') return [ENTERPRISE_MANAGED_AUTHORIZATION_EXTENSION_ID];
  if (auth?.mode === 'oauth' && auth.clientId !== undefined) return [OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID];
  return [];
}
