/**
 * A local-mode authorization server for agents (#1614). IDP_JWKS (the enterprise identity provider's public keys,
 * JSON) turns on ID-JAG redemption for `enterprise-agent`, which authenticates with AGENT_SECRET and may also use the
 * client_credentials grant; the identity provider may name the tenant `acme`, the caller's tenant. DPoP-bound tokens
 * are on; DPOP_REQUIRED=1 refuses bearer tokens.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ChatApp } from './apps/chat';

const port = parseInt(process.env['PORT'] ?? '50720', 10);
const idpJwks = process.env['IDP_JWKS'];

@FrontMcp({
  info: { name: 'Demo E2E Agent Auth', version: '0.1.0' },
  apps: [ChatApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'local',
    allowedScopes: ['chat.read', 'chat.history'],
    clientCredentials: true,
    tenant: 'tenant',
    dpop: { required: process.env['DPOP_REQUIRED'] === '1' },
    ...(idpJwks && {
      idJag: {
        issuers: [{ issuer: 'https://idp.agent-auth.example.test', jwks: JSON.parse(idpJwks), tenants: ['acme'] }],
      },
    }),
    dcr: {
      clients: [
        {
          clientId: 'enterprise-agent',
          clientSecret: process.env['AGENT_SECRET'] ?? 'agent-auth-e2e-value',
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: ['urn:ietf:params:oauth:grant-type:jwt-bearer', 'client_credentials'],
          scope: 'chat.read',
        },
      ],
    },
  },
})
export default class Server {}
