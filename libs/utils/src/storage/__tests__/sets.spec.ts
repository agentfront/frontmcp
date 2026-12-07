/**
 * `addToSet()`, `removeFromSet()` and `setMembers()`: a set under one key, which lives at least as long as its members.
 */
import { FileSystemStorageAdapter } from '../adapters/filesystem';
import { MemoryStorageAdapter } from '../adapters/memory';
import { RedisStorageAdapter } from '../adapters/redis';
import { UpstashStorageAdapter } from '../adapters/upstash';
import { StorageNotSupportedError, StorageOperationError } from '../errors';
import { createRootStorage } from '../namespace';
import type { StorageAdapter } from '../types';
import { ADD_TO_SET_SCRIPT, REMOVE_FROM_SET_SCRIPT, SET_MEMBERS_SCRIPT } from '../utils/compare-and-delete';
import { storedSetTtlMs } from '../utils/stored-set';

describe('sets', () => {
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

    it('adds each member once, removes members, and deletes a set left empty', async () => {
      await adapter.addToSet('index', ['crm', 'jira']);
      await adapter.addToSet('index', ['crm']);

      expect((await adapter.setMembers('index')).sort()).toEqual(['crm', 'jira']);
      await adapter.removeFromSet('index', ['crm', 'missing']);
      expect(await adapter.setMembers('index')).toEqual(['jira']);
      await adapter.removeFromSet('index', ['jira']);
      expect(await adapter.exists('index')).toBe(false);
      expect(await adapter.setMembers('index')).toEqual([]);
    });

    it('raises the TTL to the longest member, and never gives a set without expiry one', async () => {
      await adapter.addToSet('index', ['crm'], { ttlSeconds: 60 });
      await adapter.addToSet('index', ['jira'], { ttlSeconds: 10 });
      expect(await adapter.ttl('index')).toBe(60);

      await adapter.addToSet('index', ['notes'], { ttlSeconds: 600 });
      expect(await adapter.ttl('index')).toBe(600);

      await adapter.addToSet('index', ['forever']);
      expect(await adapter.ttl('index')).toBe(-1);
      await adapter.addToSet('index', ['short'], { ttlSeconds: 5 });
      expect(await adapter.ttl('index')).toBe(-1);
    });

    it('keeps the TTL when members are removed, and is gone once it expired', async () => {
      await adapter.addToSet('index', ['crm', 'jira'], { ttlSeconds: 30 });
      await adapter.removeFromSet('index', ['crm']);
      expect(await adapter.ttl('index')).toBe(30);

      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      expect(await adapter.setMembers('index')).toEqual([]);
    });

    it('refuses a key that holds another value', async () => {
      await adapter.set('index', 'not a set');

      await expect(adapter.setMembers('index')).rejects.toThrow(StorageOperationError);
      await expect(adapter.addToSet('index', ['crm'])).rejects.toThrow(StorageOperationError);
    });
  });

  describe('storedSetTtlMs', () => {
    it('answers no expiry without a TTL or for a set without one, else the longer of both', () => {
      expect(storedSetTtlMs(null, undefined)).toBeUndefined();
      expect(storedSetTtlMs(5_000, undefined)).toBeUndefined();
      expect(storedSetTtlMs(-1, 60)).toBeUndefined();
      expect(storedSetTtlMs(null, 60)).toBe(60_000);
      expect(storedSetTtlMs(90_000, 60)).toBe(90_000);
      expect(storedSetTtlMs(5_000, 60)).toBe(60_000);
    });
  });

  describe('Redis adapter', () => {
    async function redisWith(evalResult: unknown = 1) {
      const client = { ping: jest.fn().mockResolvedValue('PONG'), eval: jest.fn().mockResolvedValue(evalResult) };
      const adapter = new RedisStorageAdapter({
        client: client as unknown as import('ioredis').Redis,
        keyPrefix: 'app:',
      });
      await adapter.connect();
      return { adapter, client };
    }

    it('runs one script per call on the one prefixed key, so it works on a Redis Cluster', async () => {
      const { adapter, client } = await redisWith(['crm']);

      await adapter.addToSet('index', ['crm', 'jira'], { ttlSeconds: 60 });
      await adapter.addToSet('index', ['notes']);
      await adapter.removeFromSet('index', ['crm']);
      const members = await adapter.setMembers('index');

      expect(client.eval.mock.calls).toEqual([
        [ADD_TO_SET_SCRIPT, 1, 'app:index', '60', 'crm', 'jira'],
        [ADD_TO_SET_SCRIPT, 1, 'app:index', '0', 'notes'],
        [REMOVE_FROM_SET_SCRIPT, 1, 'app:index', 'crm'],
        [SET_MEMBERS_SCRIPT, 1, 'app:index'],
      ]);
      expect(members).toEqual(['crm']);
    });

    it('sends nothing for no members', async () => {
      const { adapter, client } = await redisWith();

      await adapter.addToSet('index', []);
      await adapter.removeFromSet('index', []);

      expect(client.eval).not.toHaveBeenCalled();
    });

    it('raises the TTL in the script only when the set is new or lives shorter, and persists it without one', () => {
      expect(ADD_TO_SET_SCRIPT).toContain("redis.call('SADD', KEYS[1], unpack(ARGV, 2))");
      expect(ADD_TO_SET_SCRIPT).toContain("if ttl == 0 then redis.call('PERSIST', KEYS[1])");
      expect(ADD_TO_SET_SCRIPT).toContain('left == -2 or (left >= 0 and left < ttl * 1000)');
    });
  });

  describe('Upstash adapter', () => {
    it('runs the same scripts with keys and arguments apart', async () => {
      const client = { eval: jest.fn().mockResolvedValue(null) };
      const adapter = new UpstashStorageAdapter({ url: 'https://upstash.example.com', token: 'placeholder' });
      (adapter as unknown as { client: unknown }).client = client;
      (adapter as unknown as { connected: boolean }).connected = true;

      await adapter.addToSet('index', ['crm'], { ttlSeconds: 30 });
      await adapter.removeFromSet('index', ['crm']);

      expect(await adapter.setMembers('index')).toEqual([]);
      expect(client.eval.mock.calls).toEqual([
        [ADD_TO_SET_SCRIPT, ['index'], ['30', 'crm']],
        [REMOVE_FROM_SET_SCRIPT, ['index'], ['crm']],
        [SET_MEMBERS_SCRIPT, ['index'], []],
      ]);
    });
  });

  describe('backends without sets', () => {
    it('refuse by default', async () => {
      const adapter = new FileSystemStorageAdapter({ baseDir: '/nonexistent' });

      await expect(adapter.addToSet('index', ['crm'])).rejects.toThrow(StorageNotSupportedError);
      await expect(adapter.removeFromSet('index', ['crm'])).rejects.toThrow(StorageNotSupportedError);
      await expect(adapter.setMembers('index')).rejects.toThrow(StorageNotSupportedError);
    });
  });

  describe('namespaced storage', () => {
    it('prefixes the key', async () => {
      const adapter = new MemoryStorageAdapter({ enableSweeper: false });
      await adapter.connect();
      const vault = createRootStorage(adapter).namespace('vault');

      await vault.addToSet('index', ['crm'], { ttlSeconds: 60 });

      expect(await adapter.setMembers('vault:index')).toEqual(['crm']);
      expect(await vault.setMembers('index')).toEqual(['crm']);
      await vault.removeFromSet('index', ['crm']);
      expect(await adapter.exists('vault:index')).toBe(false);
      await adapter.disconnect();
    });

    it('refuses over an adapter without sets', async () => {
      const root = createRootStorage({ get: jest.fn() } as unknown as StorageAdapter);

      await expect(root.addToSet('index', ['crm'])).rejects.toThrow(StorageNotSupportedError);
      await expect(root.setMembers('index')).rejects.toThrow(StorageNotSupportedError);
    });
  });
});
