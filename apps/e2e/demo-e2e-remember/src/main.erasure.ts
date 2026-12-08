import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ErasureApp } from './apps/erasure';

const port = parseInt(process.env['PORT'] ?? '3119', 10);
const provider = process.env['IDP_PROVIDER_URL'] ?? 'http://localhost:0';

@FrontMcp({
  info: { name: 'Demo E2E Remember Erasure', version: '0.1.0' },
  apps: [ErasureApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'transparent',
    provider,
    providerConfig: { name: 'mock-idp', dcrEnabled: false },
    expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] || provider,
    requiredScopes: [],
    allowAnonymous: false,
    tenant: 'org',
  },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
