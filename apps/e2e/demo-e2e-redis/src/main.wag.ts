/**
 * A local-mode server that redeems Workload Authorization Grants with its token storage on Redis (REDIS_URL), so
 * several instances share one record of the used grants. WAG_JWKS holds the platform's public keys (JSON), and
 * WAG_MAX_AGENTS, when set, the entry's maxAgents.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { SessionsApp } from './apps/sessions';

const port = parseInt(process.env['PORT'] ?? '50300', 10);
const maxAgents = process.env['WAG_MAX_AGENTS'];

@FrontMcp({
  info: { name: 'Demo E2E Redis WAG', version: '0.1.0' },
  apps: [SessionsApp],
  logging: { level: LogLevel.Warn },
  http: { port, security: { dnsRebindingProtection: { enabled: false } } },
  auth: {
    mode: 'local',
    local: { issuer: 'https://mcp.wag-e2e.example.test' },
    tokenStorage: { redis: { url: process.env['REDIS_URL'] ?? 'redis://localhost:6379', keyPrefix: 'wag-e2e:' } },
    assertionGrants: {
      issuers: [
        {
          profile: 'wag',
          id: 'platform',
          issuer: 'https://wip.wag-e2e.example.test',
          jwks: JSON.parse(process.env['WAG_JWKS'] ?? '{"keys":[]}'),
          scopes: ['chat.read'],
          ...(maxAgents !== undefined && { maxAgents: Number(maxAgents) }),
        },
      ],
    },
  },
})
export default class Server {}
