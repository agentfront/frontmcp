import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ComputeApp } from './apps/compute';

const port = parseInt(process.env['PORT'] ?? '3106', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'];

const auth = idpProviderUrl
  ? {
      mode: 'transparent' as const,
      provider: idpProviderUrl,
      providerConfig: { name: 'mock-idp', dcrEnabled: false },
      expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] || idpProviderUrl,
      requiredScopes: [],
      allowAnonymous: false,
    }
  : { mode: 'public' as const, sessionTtl: 3600, anonymousScopes: ['anonymous'] };

@FrontMcp({
  info: { name: 'Demo E2E Cache', version: '0.1.0' },
  apps: [ComputeApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth,
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
})
export default class Server {}
