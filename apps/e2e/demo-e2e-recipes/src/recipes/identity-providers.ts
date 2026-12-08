import type { AuthOptionsInput } from '@frontmcp/sdk';

/**
 * Identity provider presets for `transparent` mode (the provider's tokens reach the server) and `remote` mode
 * (FrontMCP signs users in at the provider and issues its own tokens). Replace the placeholders.
 */
export const identityProviderPresets = {
  auth0: {
    transparent: {
      mode: 'transparent',
      provider: 'https://your-tenant.us.auth0.com/',
      expectedAudience: 'https://mcp.example.com',
    },
    remote: {
      mode: 'remote',
      provider: 'https://your-tenant.us.auth0.com/',
      clientId: 'auth0-client-id',
      clientSecret: 'auth0-client-secret',
      scopes: ['openid', 'profile', 'email', 'offline_access'],
    },
  },
  okta: {
    transparent: {
      mode: 'transparent',
      provider: 'https://your-org.okta.com/oauth2/default',
      expectedAudience: 'api://default',
    },
    remote: {
      mode: 'remote',
      provider: 'https://your-org.okta.com/oauth2/default',
      clientId: 'okta-client-id',
      clientSecret: 'okta-client-secret',
      scopes: ['openid', 'profile', 'email', 'offline_access'],
    },
  },
  entraId: {
    transparent: {
      mode: 'transparent',
      provider: 'https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0',
      expectedAudience: '11111111-1111-1111-1111-111111111111',
    },
    remote: {
      mode: 'remote',
      provider: 'https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0',
      clientId: '11111111-1111-1111-1111-111111111111',
      clientSecret: 'entra-client-secret',
      scopes: ['openid', 'profile', 'email', 'offline_access'],
    },
  },
  keycloak: {
    transparent: {
      mode: 'transparent',
      provider: 'https://keycloak.example.com/realms/acme',
      expectedAudience: 'mcp-server',
    },
    remote: {
      mode: 'remote',
      provider: 'https://keycloak.example.com/realms/acme',
      clientId: 'mcp-server',
      clientSecret: 'keycloak-client-secret',
      scopes: ['openid', 'profile', 'email'],
    },
  },
  clerk: {
    transparent: {
      mode: 'transparent',
      provider: 'https://your-app.clerk.accounts.dev',
      expectedAudience: 'https://mcp.example.com',
    },
    remote: {
      mode: 'remote',
      provider: 'https://your-app.clerk.accounts.dev',
      clientId: 'clerk-oauth-client-id',
      clientSecret: 'clerk-oauth-client-secret',
      scopes: ['openid', 'profile', 'email'],
    },
  },
  workos: {
    transparent: {
      mode: 'transparent',
      provider: 'https://your-subdomain.authkit.app',
      expectedAudience: 'client_01EXAMPLE',
    },
    remote: {
      mode: 'remote',
      provider: 'https://your-subdomain.authkit.app',
      clientId: 'client_01EXAMPLE',
      clientSecret: 'workos-api-key',
      scopes: ['openid', 'profile', 'email', 'offline_access'],
    },
  },
} satisfies Record<string, { transparent: AuthOptionsInput; remote: AuthOptionsInput }>;
