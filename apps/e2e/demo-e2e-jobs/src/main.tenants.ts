/**
 * Jobs server with `auth.tenant`: transparent auth over the keys in `JOBS_E2E_JWKS`, the tenant read from `org_id`,
 * and runtime registration on, so the e2e can check that runs and runtime workflows belong to the tenant they came from.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { PermissionsApp } from './apps/permissions';

const DEFAULT_PORT = 3127;
const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : DEFAULT_PORT;

@FrontMcp({
  info: { name: 'Demo E2E Jobs Tenants', version: '0.1.0' },
  apps: [PermissionsApp],
  logging: { level: LogLevel.Warn, enableConsole: true },
  http: { port },
  auth: {
    mode: 'transparent',
    provider: process.env['JOBS_E2E_ISSUER'] ?? 'https://auth.jobs-e2e.test',
    providerConfig: { jwks: JSON.parse(process.env['JOBS_E2E_JWKS'] ?? '{"keys":[]}') },
    requireAudience: false,
    tenant: 'org_id',
  },
  jobs: { enabled: true, allowDynamicRegistration: true },
  future: { privateRuntimeEntries: true },
})
export default class Server {}
