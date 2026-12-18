/**
 * A local-mode server that redeems Workload Authorization Grants with its token storage on Redis (REDIS_URL), so
 * several instances share one record of the used grants. WAG_JWKS holds the platform's public keys (JSON), and
 * WAG_MAX_AGENTS, when set, the entry's maxAgents. WAG_WITHOUT_CONDITIONAL_WRITES=1 serves the storage without
 * conditional writes, as Cloudflare KV, with allowPerInstanceReplay. WAG_ENTRY_ISSUER overrides the entry's issuer.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';
import { RedisStorageAdapter, StorageNotSupportedError, type SetOptions } from '@frontmcp/utils';

import { SessionsApp } from './apps/sessions';

const port = parseInt(process.env['PORT'] ?? '50300', 10);
const maxAgents = process.env['WAG_MAX_AGENTS'];
const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
const withoutConditionalWrites = process.env['WAG_WITHOUT_CONDITIONAL_WRITES'] === '1';

/** Redis with no conditional write, as Cloudflare KV. */
class StorageWithoutConditionalWrites extends RedisStorageAdapter {
  override async set(key: string, value: string, options?: SetOptions): Promise<void> {
    if (options?.ifNotExists || options?.ifExists) throw new StorageNotSupportedError('conditional set', 'kv-like');
    return super.set(key, value, options);
  }

  override async setIfAbsent(): Promise<boolean> {
    throw new StorageNotSupportedError('setIfAbsent', 'kv-like');
  }

  override async setIfEquals(): Promise<boolean> {
    throw new StorageNotSupportedError('setIfEquals', 'kv-like');
  }

  override async deleteIfEquals(): Promise<boolean> {
    throw new StorageNotSupportedError('deleteIfEquals', 'kv-like');
  }
}

@FrontMcp({
  info: { name: 'Demo E2E Redis WAG', version: '0.1.0' },
  apps: [SessionsApp],
  logging: { level: LogLevel.Warn },
  http: { port, security: { dnsRebindingProtection: { enabled: false } } },
  auth: {
    mode: 'local',
    local: { issuer: 'https://mcp.wag-e2e.example.test' },
    tokenStorage: withoutConditionalWrites
      ? { adapter: new StorageWithoutConditionalWrites({ url: redisUrl, keyPrefix: 'wag-e2e:' }) }
      : { redis: { url: redisUrl, keyPrefix: 'wag-e2e:' } },
    assertionGrants: {
      allowPerInstanceReplay: withoutConditionalWrites,
      issuers: [
        {
          profile: 'wag',
          id: 'platform',
          issuer: process.env['WAG_ENTRY_ISSUER'] ?? 'https://wip.wag-e2e.example.test',
          jwks: JSON.parse(process.env['WAG_JWKS'] ?? '{"keys":[]}'),
          scopes: ['chat.read'],
          ...(maxAgents !== undefined && { maxAgents: Number(maxAgents) }),
        },
      ],
    },
  },
})
export default class Server {}
