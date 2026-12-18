/**
 * LOCAL-mode auth server for e2e/local-auth-request-host-checks.e2e.spec.ts. Its `info.name` comes from SERVER_NAME,
 * so one entry runs several servers that share JWT_SECRET. Two clients may use client_credentials: `machine-agent`
 * with a client secret, and `signing-agent` with private_key_jwt, its public key given as the JSON JWK in
 * SIGNING_AGENT_JWK. STRICT_REQUEST_HOST=1 sets `future.strictRequestHost`, EXPECTED_AUDIENCE `auth.expectedAudience`.
 */
import { FrontMcp, LogLevel, type LocalDcrClient, type LocalDcrConfig } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';

const parsedPort = parseInt(process.env['PORT'] ?? '3158', 10);
const signingAgentJwk = process.env['SIGNING_AGENT_JWK'];

const dcr: LocalDcrConfig = {
  clients: [
    {
      clientId: 'machine-agent',
      clientSecret: process.env['MACHINE_AGENT_SECRET'] ?? 'machine-agent-e2e-value',
      tokenEndpointAuthMethod: 'client_secret_post',
      grantTypes: ['client_credentials'],
      scope: 'read',
    },
    ...(signingAgentJwk
      ? [
          {
            clientId: 'signing-agent',
            tokenEndpointAuthMethod: 'private_key_jwt',
            jwks: { keys: [JSON.parse(signingAgentJwk)] },
            grantTypes: ['client_credentials'],
            scope: 'read',
          } satisfies LocalDcrClient,
        ]
      : []),
  ],
};

@FrontMcp({
  info: { name: process.env['SERVER_NAME'] ?? 'Demo E2E Local Auth Request Host', version: '0.1.0' },
  apps: [NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port: Number.isNaN(parsedPort) ? 3158 : parsedPort },
  future: { strictRequestHost: process.env['STRICT_REQUEST_HOST'] === '1' },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    allowDefaultPublic: false,
    requireEmail: false,
    clientCredentials: true,
    allowedScopes: ['read'],
    dcr,
    ...(process.env['EXPECTED_AUDIENCE'] && { expectedAudience: process.env['EXPECTED_AUDIENCE'] }),
  },
  transport: {
    sessionMode: 'stateful',
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
