/**
 * A local-mode authorization server for agents (#1614). IDP_JWKS (the enterprise identity provider's public keys,
 * JSON) adds an `id-jag` entry to auth.assertionGrants for `enterprise-agent`, which authenticates with AGENT_SECRET
 * and may also use the client_credentials grant; the identity provider may name the tenant `acme`, the caller's
 * tenant. The issuer is pinned: FRONTMCP_PUBLIC_URL when set, else local.issuer on localhost, unless ISSUER_PIN=off
 * (then FRONTMCP_ALLOWED_HOSTS names the addresses). HOST_CHECK=off turns
 * DNS-rebinding protection off. People sign in as the `username` they type. DPoP-bound tokens are on; DPOP_REQUIRED=1
 * refuses bearer tokens.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ChatApp } from './apps/chat';

const port = parseInt(process.env['PORT'] ?? '50720', 10);
const idpJwks = process.env['IDP_JWKS'];
const publicUrlPinned = !!process.env['FRONTMCP_PUBLIC_URL'];
const localIssuerPinned = !publicUrlPinned && process.env['ISSUER_PIN'] !== 'off';

@FrontMcp({
  info: { name: 'Demo E2E Agent Auth', version: '0.1.0' },
  apps: [ChatApp],
  logging: { level: LogLevel.Warn },
  http: {
    port,
    ...(process.env['HOST_CHECK'] === 'off' && { security: { dnsRebindingProtection: { enabled: false } } }),
  },
  auth: {
    mode: 'local',
    ...(localIssuerPinned && { local: { issuer: `http://localhost:${port}` } }),
    allowedScopes: ['chat.read', 'chat.history'],
    clientCredentials: true,
    tenant: 'tenant',
    dpop: { required: process.env['DPOP_REQUIRED'] === '1' },
    ...(idpJwks && {
      assertionGrants: {
        issuers: [
          {
            profile: 'id-jag',
            id: 'agent-auth-idp',
            issuer: 'https://idp.agent-auth.example.test',
            jwks: JSON.parse(idpJwks),
            tenants: ['acme'],
          },
        ],
      },
    }),
    login: { fields: { username: { type: 'text', label: 'Username', required: true } } },
    authenticate: async (input) => ({ ok: true, sub: input.fields['username'] }),
    dcr: {
      clients: [
        {
          clientId: 'enterprise-agent',
          clientSecret: process.env['AGENT_SECRET'] ?? 'agent-auth-e2e-value',
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: ['urn:ietf:params:oauth:grant-type:jwt-bearer', 'client_credentials'],
          scope: 'chat.read',
        },
        { clientId: 'desk-app', redirectUris: ['http://127.0.0.1:5555/cb'] },
      ],
    },
  },
})
export default class Server {}
