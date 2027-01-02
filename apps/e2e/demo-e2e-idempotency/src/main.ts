import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { PaymentsApp } from './apps/payments';

const port = parseInt(process.env['PORT'] ?? '3116', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'];
const idempotencyFile = process.env['IDEMPOTENCY_SQLITE'];
const maxResultBytes = process.env['IDEMPOTENCY_MAX_RESULT_BYTES'];

@FrontMcp({
  info: { name: 'Demo E2E Idempotency', version: '0.1.0' },
  apps: [PaymentsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: idpProviderUrl
    ? {
        mode: 'transparent',
        provider: idpProviderUrl,
        providerConfig: { name: 'mock-idp', dcrEnabled: false },
        expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] ?? idpProviderUrl,
        requiredScopes: [],
        allowAnonymous: false,
        tenant: 'org',
        // The specs call with tokens that name no tenant too
        tenantRequired: false,
      }
    : { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  elicitation: { enabled: true },
  idempotency: {
    ...(idempotencyFile && { store: { sqlite: { path: idempotencyFile } } }),
    ...(maxResultBytes && { maxResultBytes: Number(maxResultBytes) }),
  },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
