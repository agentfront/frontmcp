/**
 * Remember on Cloudflare KV, which refuses a TTL under 60 seconds: an update in an entry's last minute keeps its
 * deadline, and the store keeps the row for the KV minimum.
 */
import type { FrontMcpContext } from '@frontmcp/sdk';
import type { CloudflareKvNamespace } from '@frontmcp/utils';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { RememberStorageProvider } from '../providers/remember-storage.provider';
import type { RememberPluginOptions } from '../remember.types';

function kvNamespace() {
  const rows = new Map<string, string>();
  const ttls: number[] = [];
  const namespace: CloudflareKvNamespace = {
    get: async (key) => rows.get(key) ?? null,
    put: async (key, value, options) => {
      if (options?.expirationTtl !== undefined) ttls.push(options.expirationTtl);
      rows.set(key, value);
    },
    delete: async (key) => void rows.delete(key),
    list: async (options) => ({
      keys: [...rows.keys()].filter((name) => name.startsWith(options?.prefix ?? '')).map((name) => ({ name })),
      list_complete: true,
    }),
  };
  return { namespace, ttls };
}

const config: RememberPluginOptions = {
  type: 'storage',
  storage: { type: 'cloudflare-kv' },
  keyPrefix: 'remember:',
  encryption: { enabled: false },
  skipLegacyPurge: true,
} as RememberPluginOptions;

function sessionContext(): FrontMcpContext {
  return {
    sessionId: 'session-kv',
    authInfo: { sessionId: 'session-kv', clientId: 'caller', extra: { sub: 'caller' } },
  } as unknown as FrontMcpContext;
}

describe('Remember on Cloudflare KV', () => {
  let now: number;

  beforeEach(() => {
    now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => jest.restoreAllMocks());

  it('updates an entry in its last minute, keeping its deadline', async () => {
    const { namespace, ttls } = kvNamespace();
    const store = new RememberStorageProvider({ storage: { type: 'cloudflare-kv', cloudflareKv: { namespace } } });
    await store.initialize();
    const remember = new RememberAccessor(store, sessionContext(), config);

    await remember.set('draft', 'v1', { ttl: 60 });
    now += 2_000;

    await expect(remember.update('draft', 'v2')).resolves.toBe(true);
    expect(Math.min(...ttls)).toBe(60);
    await expect(remember.get('draft')).resolves.toBe('v2');

    now += 58_500;
    await expect(remember.knows('draft')).resolves.toBe(false);
    await expect(remember.get('draft')).resolves.toBeUndefined();
    await store.close();
  });

  it('leaves an entry past its deadline out of the quota, though KV keeps its rows for a minute', async () => {
    const { namespace } = kvNamespace();
    const store = new RememberStorageProvider({ storage: { type: 'cloudflare-kv', cloudflareKv: { namespace } } });
    await store.initialize();
    const remember = new RememberAccessor(store, sessionContext(), { ...config, quota: { maxEntries: 1 } });

    await remember.set('a', 'first', { ttl: 1 });
    await expect(remember.set('b', 'second')).rejects.toMatchObject({ name: 'RememberQuotaExceededError' });
    now += 2_000;

    await expect(remember.set('b', 'second')).resolves.toMatchObject({ value: 'second' });
    await expect(remember.set('c', 'third')).rejects.toMatchObject({ name: 'RememberQuotaExceededError' });
    await store.close();
  });

  it('keeps a shorter TTL as given on other stores', async () => {
    const store = new RememberStorageProvider({ storage: { type: 'memory' } });
    await store.initialize();

    await store.setValue('k', 'v', 5);

    const ttl = await (store as unknown as { storage: { ttl(key: string): Promise<number | null> } }).storage.ttl('k');
    expect(ttl).toBeLessThanOrEqual(5);
    await store.close();
  });
});
