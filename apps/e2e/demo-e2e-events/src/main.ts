import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { EventsApp } from './apps/events';
import { SubscriptionAuditPlugin } from './apps/events/plugins/subscription-audit.plugin';

const port = parseInt(process.env['PORT'] ?? '3150', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'] || 'https://sample-app.frontegg.com';
const expectedAudience = process.env['IDP_EXPECTED_AUDIENCE'] || idpProviderUrl;
const sqlitePath = process.env['EVENTS_SQLITE_PATH'];
const backoffMs = parseInt(process.env['EVENTS_BACKOFF_MS'] ?? '100', 10);
const publishSecret = process.env['EVENTS_PUBLISH_SECRET'];
const publishBearer = process.env['EVENTS_PUBLISH_BEARER'];

/** The HTTP publish endpoint a test asks for: signed requests, bearer callers with the admin role, open, or none. */
function publishEndpoint() {
  if (publishSecret) return { enabled: true, secret: publishSecret };
  if (publishBearer === 'admin') return { enabled: true, authorities: 'admin' };
  // Neither secret nor authorities: the server refuses to start
  return publishBearer === 'open' ? { enabled: true } : undefined;
}

const heartbeatMs = parseInt(process.env['EVENTS_HEARTBEAT_MS'] ?? '25000', 10);
const nextPollMs = parseInt(process.env['EVENTS_NEXT_POLL_MS'] ?? '30000', 10);
const setupLeaseMs = parseInt(process.env['EVENTS_SETUP_LEASE_MS'] ?? '60000', 10);
const slotsPerSubscriber = process.env['EVENTS_SLOTS_PER_SUBSCRIBER'];
const reservedForHighPriority = process.env['EVENTS_RESERVED_FOR_HIGH_PRIORITY'];

@FrontMcp({
  info: { name: 'Demo E2E Events', version: '0.1.0' },
  apps: [EventsApp],
  // Hears every end of a webhook subscription (events:ended), which the subscription-audit tool answers
  plugins: [SubscriptionAuditPlugin],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'transparent',
    provider: idpProviderUrl,
    providerConfig: { name: 'mock-idp', dcrEnabled: false },
    expectedAudience,
    requiredScopes: [],
    allowAnonymous: true,
    // `EVENTS_E2E_TENANT_CLAIM` reads the caller's tenant from that claim (`auth.tenant`)
    ...(process.env['EVENTS_E2E_TENANT_CLAIM'] && { tenant: process.env['EVENTS_E2E_TENANT_CLAIM'] }),
    // `EVENTS_E2E_TENANT_OPTIONAL=1` serves a token without that claim too (`tenantRequired: false`)
    ...(process.env['EVENTS_E2E_TENANT_OPTIONAL'] === '1' && { tenantRequired: false }),
  },
  authorities: {
    claimsMapping: { roles: 'roles', tenantId: 'tenantId' },
    profiles: { admin: { roles: { any: ['admin'] } } },
  },
  events: {
    // A test that restarts the server keeps subscriptions and pending deliveries in a SQLite file
    store: sqlitePath ? { sqlite: { path: sqlitePath } } : undefined,
    // The receiver of the tests listens on 127.0.0.1 over http, which only this test option accepts
    // Every receiver of the tests is on 127.0.0.1, one host for the limit of verification attempts
    webhook: {
      unsafeAllowLocalCallbacks: true,
      // Tests of the order of deliveries give a subscriber few slots, and reserve one for high priority
      delivery: {
        backoffMs,
        ...(slotsPerSubscriber && { concurrencyPerSubscriber: parseInt(slotsPerSubscriber, 10) }),
        ...(reservedForHighPriority && { reservedForHighPriority: parseInt(reservedForHighPriority, 10) }),
      },
      verification: { maxAttemptsPerHost: 1000 },
    },
    publishEndpoint: publishEndpoint(),
    // A test of the heartbeat of a stream shortens it
    push: { heartbeatMs },
    // Tests of webhook delivery for an event with check() and of a polling client shorten the poll interval
    poll: { nextPollMs },
    // A test that stops the server during onSubscribe shortens the time before the setup counts as abandoned
    subscriptions: { setupLeaseMs },
  },
})
export default class Server {}
