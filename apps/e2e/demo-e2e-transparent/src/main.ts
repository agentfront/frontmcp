import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TasksApp } from './apps/tasks';

const port = parseInt(process.env['PORT'] ?? '3109', 10);

// The IdP provider URL is set via environment variable
// For E2E testing, this points to a MockOAuthServer instance
// For production, this should be your real IdP (e.g., Frontegg, Auth0, etc.)
const idpProviderUrl = process.env['IDP_PROVIDER_URL'] || 'https://sample-app.frontegg.com';
// IDP_EXPECTED_AUDIENCE=none leaves auth.expectedAudience unset (e2e/transparent-allowed-hosts.e2e.spec.ts)
const audienceSetting = process.env['IDP_EXPECTED_AUDIENCE'] || idpProviderUrl;
const expectedAudience = audienceSetting === 'none' ? undefined : audienceSetting;

@FrontMcp({
  info: { name: 'Demo E2E Transparent', version: '0.1.0' },
  apps: [TasksApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'transparent',
    provider: idpProviderUrl,
    providerConfig: {
      name: 'mock-idp',
      dcrEnabled: false,
    },
    ...(expectedAudience !== undefined && { expectedAudience }),
    clientId: 'demo-e2e-transparent-cli',
    resourceMetadata: { clientId: true, audience: true },
    requiredScopes: [],
    allowAnonymous: false,
    // A Keycloak-style service account is a machine, though its sub is not its client
    principal: (claims) =>
      String(claims['preferred_username'] ?? '').startsWith('service-account-') ? { kind: 'machine' } : undefined,
  },
  transport: {
    protocol: { json: true, legacy: true },
  },
})
export default class Server {}
