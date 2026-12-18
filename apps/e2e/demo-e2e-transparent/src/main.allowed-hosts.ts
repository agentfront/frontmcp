/**
 * Transparent-mode server with no configured token audience, whose allowed hosts are ALLOWED_HOSTS (comma-separated)
 * and its loopback address, for e2e/transparent-allowed-hosts.e2e.spec.ts. EXPECTED_AUDIENCE sets
 * `auth.expectedAudience`, and STRICT_REQUEST_HOST=1 sets `future.strictRequestHost`.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TasksApp } from './apps/tasks';

const port = parseInt(process.env['PORT'] ?? '3110', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'] || 'https://sample-app.frontegg.com';
const listedHosts = (process.env['ALLOWED_HOSTS'] ?? '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);
const expectedAudience = process.env['EXPECTED_AUDIENCE'];

@FrontMcp({
  info: { name: 'Demo E2E Transparent (allowed hosts)', version: '0.1.0' },
  apps: [TasksApp],
  logging: { level: LogLevel.Warn },
  http: {
    port,
    security: {
      dnsRebindingProtection: { enabled: true, allowedHosts: [...listedHosts, `localhost:${port}`] },
    },
  },
  future: { strictRequestHost: process.env['STRICT_REQUEST_HOST'] === '1' },
  auth: {
    mode: 'transparent',
    provider: idpProviderUrl,
    providerConfig: { name: 'mock-idp', dcrEnabled: false },
    ...(expectedAudience ? { expectedAudience } : {}),
    requiredScopes: [],
    allowAnonymous: false,
  },
  transport: {
    protocol: { json: true, legacy: true },
  },
})
export default class Server {}
