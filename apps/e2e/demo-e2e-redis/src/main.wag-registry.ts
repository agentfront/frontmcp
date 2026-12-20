/**
 * A local-mode server with a WAG registry (auth.assertionGrants.registry) on shared token storage: Redis (REDIS_URL),
 * or SQLite when SQLITE_PATH is set. FRONTMCP_PUBLIC_URL and JWT_SECRET come from the test. STATIC_WAG_JWKS adds a
 * static wag entry on STATIC_WAG_ISSUER, matching STATIC_WAG_WORKSPACE when set; WAG_REGISTRY_PREVIOUS_SECRETS (comma-separated) sets registry.previousSecrets.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { WagRegistryApp } from './apps/wag-registry';

const port = parseInt(process.env['PORT'] ?? '50300', 10);
const sqlitePath = process.env['SQLITE_PATH'];
const staticJwks = process.env['STATIC_WAG_JWKS'];
const staticWorkspace = process.env['STATIC_WAG_WORKSPACE'];
const previousSecrets = process.env['WAG_REGISTRY_PREVIOUS_SECRETS']?.split(',');

@FrontMcp({
  info: { name: 'Demo E2E WAG Registry', version: '0.1.0' },
  apps: [WagRegistryApp],
  logging: { level: LogLevel.Warn },
  http: { port, security: { dnsRebindingProtection: { enabled: false } } },
  elicitation: { enabled: true },
  auth: {
    mode: 'local',
    tokenStorage: sqlitePath
      ? { sqlite: { path: sqlitePath } }
      : { redis: { url: process.env['REDIS_URL'] ?? 'redis://localhost:6379', keyPrefix: 'wag-registry-e2e:' } },
    tenant: 'org',
    // Entries an operator adds name no tenant, and their agents' tokens carry none
    tenantRequired: false,
    allowedScopes: ['chat.read', 'chat.write'],
    assertionGrants: {
      issuers: staticJwks
        ? [
            {
              profile: 'wag',
              id: 'deployed',
              issuer: process.env['STATIC_WAG_ISSUER'] ?? 'https://static.wag-registry.example.test',
              jwks: JSON.parse(staticJwks),
              ...(staticWorkspace && { match: { claim: 'workspace', value: staticWorkspace } }),
            },
          ]
        : [],
      registry: {
        admins: { roles: { any: ['registry-admin'] } },
        maxStalenessSeconds: 1,
        ...(previousSecrets && { previousSecrets }),
      },
    },
  },
})
export default class Server {}
