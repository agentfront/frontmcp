/**
 * `setIfAbsent()`: a value is stored only where the key is absent, and the call says whether it stored it.
 */
import { CloudflareKvStorageAdapter } from '../adapters/cloudflare-kv';
import { FileSystemStorageAdapter } from '../adapters/filesystem';
import { MemoryStorageAdapter } from '../adapters/memory';
import { RedisStorageAdapter } from '../adapters/redis';
import { UpstashStorageAdapter } from '../adapters/upstash';
import { StorageNotSupportedError } from '../errors';
import { createRootStorage } from '../namespace';
import type { CloudflareKvNamespace, StorageAdapter } from '../types';

const upstashSet = jest.fn();

jest.mock('@upstash/redis', () => ({
  Redis: jest.fn(() => ({ exists: jest.fn().mockResolvedValue(0), set: upstashSet })),
}));

describe('setIfAbsent()', () => {
  describe('memory adapter', () => {
    let adapter: MemoryStorageAdapter;

    beforeEach(async () => {
      adapter = new MemoryStorageAdapter({ enableSweeper: false });
      await adapter.connect();
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await adapter.disconnect();
    });

    it('stores a value once, and says no to a second call with the same value', async () => {
      await expect(adapter.setIfAbsent('lock', 'v')).resolves.toBe(true);
      await expect(adapter.setIfAbsent('lock', 'v')).resolves.toBe(false);
      await expect(adapter.get('lock')).resolves.toBe('v');
    });

    it('gives the value the TTL passed, and takes the key again once it expired', async () => {
      await expect(adapter.setIfAbsent('lock', 'a', { ttlSeconds: 1 })).resolves.toBe(true);
      await expect(adapter.ttl('lock')).resolves.toBe(1);
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);

      await expect(adapter.setIfAbsent('lock', 'b')).resolves.toBe(true);
      await expect(adapter.get('lock')).resolves.toBe('b');
    });

    it('lets one of many concurrent inserts win', async () => {
      const inserted = await Promise.all(['a', 'b', 'c'].map((value) => adapter.setIfAbsent('lock', value)));
      expect(inserted.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('Redis adapter', () => {
    it('sends SET NX with the prefixed key and the TTL, and reads its reply', async () => {
      const client = {
        ping: jest.fn().mockResolvedValue('PONG'),
        set: jest.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null),
      };
      const adapter = new RedisStorageAdapter({
        client: client as unknown as import('ioredis').Redis,
        keyPrefix: 'app:',
      });
      await adapter.connect();

      await expect(adapter.setIfAbsent('lock', 'v', { ttlSeconds: 30 })).resolves.toBe(true);
      await expect(adapter.setIfAbsent('lock', 'v')).resolves.toBe(false);
      expect(client.set.mock.calls).toEqual([
        ['app:lock', 'v', 'EX', 30, 'NX'],
        ['app:lock', 'v', 'NX'],
      ]);
    });
  });

  describe('Upstash adapter', () => {
    it('sends SET with nx and ex, and reads its reply', async () => {
      upstashSet.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
      const adapter = new UpstashStorageAdapter({
        url: 'https://example.upstash.io',
        token: 'token',
        keyPrefix: 'app:',
      });
      await adapter.connect();

      await expect(adapter.setIfAbsent('lock', 'v', { ttlSeconds: 30 })).resolves.toBe(true);
      await expect(adapter.setIfAbsent('lock', 'v')).resolves.toBe(false);
      expect(upstashSet.mock.calls).toEqual([
        ['app:lock', 'v', { nx: true, ex: 30 }],
        ['app:lock', 'v', { nx: true }],
      ]);
    });
  });

  describe('namespaced storage', () => {
    it('inserts under the namespace prefix', async () => {
      const root = createRootStorage(new MemoryStorageAdapter({ enableSweeper: false }));
      await root.connect();
      const tasks = root.namespace('tasks');

      await expect(tasks.setIfAbsent('lock', 'v', { ttlSeconds: 30 })).resolves.toBe(true);
      await expect(root.get('tasks:lock')).resolves.toBe('v');
      await expect(tasks.setIfAbsent('lock', 'w')).resolves.toBe(false);
      await root.disconnect();
    });

    it.each<[string, () => StorageAdapter]>([
      ['filesystem', () => new FileSystemStorageAdapter({ baseDir: '/tmp/frontmcp-set-if-absent' })],
      ['Cloudflare KV', () => new CloudflareKvStorageAdapter({ namespace: {} as CloudflareKvNamespace })],
    ])('refuses on the %s adapter, which checks and then writes', async (_name, create) => {
      const adapter = create();
      expect(adapter.setIfAbsent).toBeUndefined();
      await expect(createRootStorage(adapter).setIfAbsent('lock', 'v')).rejects.toBeInstanceOf(
        StorageNotSupportedError,
      );
    });
  });
});
