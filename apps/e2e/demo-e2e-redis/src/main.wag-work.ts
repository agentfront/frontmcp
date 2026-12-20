/**
 * A local-mode server with a WAG registry on Redis token storage (REDIS_URL), events delivered by webhook and by
 * stream, and jobs on Redis that agents may register: the work a WAG principal leaves behind stops once its entry is
 * disabled or removed. FRONTMCP_PUBLIC_URL and JWT_SECRET come from the test.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { WagRegistryApp } from './apps/wag-registry';
import { WagWorkApp } from './apps/wag-work';

const port = parseInt(process.env['PORT'] ?? '50310', 10);
const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';

@FrontMcp({
  info: { name: 'Demo E2E WAG Work', version: '0.1.0' },
  apps: [WagRegistryApp, WagWorkApp],
  logging: { level: LogLevel.Warn },
  http: { port, security: { dnsRebindingProtection: { enabled: false } } },
  elicitation: { enabled: true },
  // The receiver of the tests listens on 127.0.0.1 over http, which only this test option accepts
  // The retry of a failed delivery comes 3 to 6 s later, after a test disabled the entry; retries stop after 10 s
  events: {
    webhook: {
      unsafeAllowLocalCallbacks: true,
      delivery: { backoffMs: 6_000, maxBackoffMs: 12_000, retryWindowMs: 10_000 },
    },
    // An upstream read by check() is read every second
    poll: { nextPollMs: 1_000 },
    // A stream checks its reader's access again at the first heartbeat 2 s after the last check
    push: { heartbeatMs: 1_000 },
    subscriptions: { reauthorizeEveryMs: 2_000 },
  },
  // The runs live on Redis, where a detached run's own process reads and writes them
  jobs: {
    enabled: true,
    allowDynamicRegistration: true,
    store: { redis: { url: redisUrl }, keyPrefix: 'wag-work-e2e:jobs:' },
  },
  auth: {
    mode: 'local',
    tokenStorage: {
      redis: { url: redisUrl, keyPrefix: 'wag-work-e2e:' },
    },
    tenant: 'org',
    // Entries an operator adds name no tenant, and their agents' tokens carry none
    tenantRequired: false,
    allowedScopes: ['chat.read', 'chat.write'],
    assertionGrants: {
      issuers: [],
      registry: { admins: { roles: { any: ['registry-admin'] } }, maxStalenessSeconds: 1 },
    },
  },
})
export default class Server {}
