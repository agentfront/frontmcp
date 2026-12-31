/** The MCP extension "OAuth Client Credentials": a client signs in as itself, with no user. */
export const OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID = 'io.modelcontextprotocol/oauth-client-credentials' as const;

/** The MCP extension "Enterprise-Managed Authorization": a client signs a user in with an identity provider's ID-JAG. */
export const ENTERPRISE_MANAGED_AUTHORIZATION_EXTENSION_ID =
  'io.modelcontextprotocol/enterprise-managed-authorization' as const;

/** An MCP extension for signing in. */
export type AuthExtensionId =
  typeof OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID | typeof ENTERPRISE_MANAGED_AUTHORIZATION_EXTENSION_ID;
