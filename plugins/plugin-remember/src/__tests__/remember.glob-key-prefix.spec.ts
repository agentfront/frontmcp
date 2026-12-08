/**
 * A `keyPrefix` holding glob characters (`\`, `*`, `?`, `[`) is matched literally when Remember lists an owner's index
 * or a scope's keys, on the memory store and on the stores that add the prefix themselves (Redis, Upstash).
 */
import type { Redis as RedisClient } from 'ioredis';

import type { FrontMcpContext } from '@frontmcp/sdk';
import { createGlobMatcher } from '@frontmcp/utils';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import {
  callerKeyOf,
  doubledPrefixPattern,
  doubledPrefixScan,
  prefixedStorePattern,
} from '../providers/remember-key-prefix';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import RememberRedisProvider from '../providers/remember-redis.provider';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import { RememberQuotaExceededError } from '../remember.errors';
import { purgeLegacyRememberEntries } from '../remember.legacy-purge';
import type { RememberPluginOptions } from '../remember.types';

/** A Redis server in memory whose SCAN matches globs as Redis does, escapes included. */
class GlobRedisServer {
  readonly entries = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.entries.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<string> {
    this.entries.set(key, value);
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.entries.delete(key) ? 1 : 0;
  }

  async exists(key: string): Promise<number> {
    return this.entries.has(key) ? 1 : 0;
  }

  /** The store's compare-and-delete and compare-and-replace scripts. */
  async eval(script: string, _keyCount: number, key: string, expected: string, value?: string): Promise<number> {
    if (this.entries.get(key) !== expected) return 0;
    if (script.includes("'SET'") && value !== undefined) this.entries.set(key, value);
    else this.entries.delete(key);
    return 1;
  }

  async scan(_cursor: string, _match: string, pattern: string): Promise<[string, string[]]> {
    const matches = createGlobMatcher(pattern);
    return ['0', [...this.entries.keys()].filter(matches)];
  }
}

const caller = {
  sessionId: 'session-a',
  authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
} as unknown as FrontMcpContext;

const config = (keyPrefix: string): RememberPluginOptions =>
  ({
    type: 'memory',
    keyPrefix,
    encryption: { enabled: false },
    skipLegacyPurge: true,
    quota: { maxEntries: 1 },
  }) as RememberPluginOptions;

const PREFIXES = ['p\\:', 'p*:', 'p?[x]:'];

const stores: Array<[string, (keyPrefix: string) => RememberStoreInterface]> = [
  ['memory', () => new RememberMemoryProvider()],
  [
    'Redis',
    (keyPrefix) =>
      new RememberRedisProvider({
        type: 'redis-client',
        client: new GlobRedisServer() as unknown as RedisClient,
        keyPrefix,
      }),
  ],
];

describe.each(stores)('a keyPrefix with glob characters on the %s store', (_name, storeFor) => {
  it.each(PREFIXES)('counts the values already stored under %p against the quota', async (keyPrefix) => {
    const alice = new RememberAccessor(storeFor(keyPrefix), caller, config(keyPrefix));
    await alice.set('one', 1, { scope: 'user' });

    await expect(alice.set('two', 2, { scope: 'user' })).rejects.toBeInstanceOf(RememberQuotaExceededError);
    await expect(alice.list({ scope: 'user' })).resolves.toEqual(['one']);
  });

  it('lists only the keys under its own prefix, not those a glob reading of it would match', async () => {
    const store = storeFor('p*:');
    const other = new RememberAccessor(store, caller, { ...config('pX:'), quota: undefined });
    await other.set('elsewhere', 1, { scope: 'user' });
    const alice = new RememberAccessor(store, caller, config('p*:'));

    await alice.set('one', 1, { scope: 'user' });

    await expect(alice.list({ scope: 'user' })).resolves.toEqual(['one']);
  });
});

describe('the legacy purge with a keyPrefix holding glob characters', () => {
  it('deletes only the entries under its own prefix', async () => {
    const store = new RememberMemoryProvider();
    const entry = { value: 1, createdAt: 1, updatedAt: 1 };
    await store.setValue('p*:user:old', entry);
    await store.setValue('pX:user:kept', entry);

    await expect(purgeLegacyRememberEntries(store, 'p*:')).resolves.toBe(1);
    await expect(store.keys('*')).resolves.toEqual(['pX:user:kept']);
  });
});

describe('store glob prefixing', () => {
  it('recognises a glob that carries the prefix escaped, or as given, and escapes the prefix it adds', () => {
    expect(prefixedStorePattern('p\\:', 'p\\\\:v2:*')).toBe('p\\\\:v2:*');
    expect(prefixedStorePattern('p\\:', 'p\\:v2:*')).toBe('p\\:v2:*');
    expect(prefixedStorePattern('p*:', 'v2:*')).toBe('p\\*:v2:*');
    expect(prefixedStorePattern('', 'v2:*')).toBe('v2:*');
    expect(doubledPrefixPattern('p*:', 'p\\*:v2:*')).toBe('p\\*:p\\*:v2:*');
    expect(doubledPrefixPattern('p*:', 'v2:*')).toBeUndefined();
    expect(callerKeyOf('p*:', 'p\\*:v2:*', 'p*:v2:a')).toBe('p*:v2:a');
    expect(callerKeyOf('p*:', 'v2:*', 'p*:v2:a')).toBe('v2:a');
  });

  it('scans the doubled prefix by its literal start when the doubled glob would pass the 500-character limit', () => {
    const keyPrefix = ']'.repeat(130);
    const pattern = `${'\\]'.repeat(130)}v2:global:*`;
    const scan = doubledPrefixScan(keyPrefix, pattern);

    expect(scan?.match.length).toBeLessThanOrEqual(500);
    expect(scan?.matches(`${keyPrefix}${keyPrefix}v2:global:a`)).toBe(true);
    expect(scan?.matches(`${keyPrefix}${keyPrefix}v2:user:a`)).toBe(false);
    expect(doubledPrefixScan('p*:', 'p\\*:v2:*')).toEqual({ match: 'p\\*:p\\*:v2:*', matches: expect.any(Function) });
  });
});

describe('a keyPrefix whose escaped globs run long', () => {
  const unlimited = (keyPrefix: string) => ({ ...config(keyPrefix), quota: undefined }) as RememberPluginOptions;

  it('lists global keys on Redis, the 1.x doubled-prefix ones included, when the doubled glob is too long', async () => {
    const keyPrefix = ']'.repeat(130);
    const server = new GlobRedisServer();
    const store = new RememberRedisProvider({
      type: 'redis-client',
      client: server as unknown as RedisClient,
      keyPrefix,
    });
    const accessor = new RememberAccessor(store, caller, unlimited(keyPrefix));
    await accessor.set('legacy', 1, { scope: 'global' });
    const legacyEntry = server.entries.get(`${keyPrefix}v2:global:legacy`) ?? '';
    server.entries.delete(`${keyPrefix}v2:global:legacy`);
    server.entries.set(`${keyPrefix}${keyPrefix}v2:global:legacy`, legacyEntry);
    server.entries.set(`${keyPrefix}${keyPrefix}v2:user:other`, legacyEntry);
    await accessor.set('current', 2, { scope: 'global' });

    await expect(accessor.list({ scope: 'global' }).then((keys) => keys.sort())).resolves.toEqual([
      'current',
      'legacy',
    ]);
  });

  it('lists global keys on the memory store when the escaped scope prefix fills the whole glob', async () => {
    const keyPrefix = ']'.repeat(250);
    const store = new RememberMemoryProvider();
    await store.setValue(`${']'.repeat(249)}v2:global:other`, 'not under the prefix');
    const accessor = new RememberAccessor(store, caller, unlimited(keyPrefix));
    await accessor.set('one', 1, { scope: 'global' });

    await expect(accessor.list({ scope: 'global' })).resolves.toEqual(['one']);
  });
});
