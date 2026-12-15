/**
 * A local-mode server with a WAG registry on Redis token storage (REDIS_URL), events delivered by webhook and jobs:
 * the work a WAG principal leaves behind stops once its entry is disabled or removed. FRONTMCP_PUBLIC_URL and
 * JWT_SECRET come from the test.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { WagRegistryApp } from './apps/wag-registry';
import { WagWorkApp } from './apps/wag-work';

const port = parseInt(process.env['PORT'] ?? '50310', 10);

@FrontMcp({
  info: { name: 'Demo E2E WAG Work', version: '0.1.0' },
  apps: [WagRegistryApp, WagWorkApp],
  logging: { level: LogLevel.Warn },
  http: { port, security: { dnsRebindingProtection: { enabled: false } } },
  elicitation: { enabled: true },
  // The receiver of the tests listens on 127.0.0.1 over http, which only this test option accepts
  events: { webhook: { unsafeAllowLocalCallbacks: true } },
  jobs: { enabled: true },
  auth: {
    mode: 'local',
    tokenStorage: {
      redis: { url: process.env['REDIS_URL'] ?? 'redis://localhost:6379', keyPrefix: 'wag-work-e2e:' },
    },
    tenant: 'org',
    allowedScopes: ['chat.read', 'chat.write'],
    assertionGrants: {
      issuers: [],
      registry: { admins: { roles: { any: ['registry-admin'] } }, maxStalenessSeconds: 1 },
    },
  },
})
export default class Server {}
