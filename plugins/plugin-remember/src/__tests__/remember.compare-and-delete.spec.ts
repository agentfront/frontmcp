/**
 * Compare-and-delete (#1847): the Upstash store deletes with one Lua script through its REST API, and the generic
 * key-value store uses its storage's own compare-and-delete. A value another writer replaced between a read and the
 * delete survives the retention sweep, and a write the quota refused takes back only its own index entry.
 */
import 'reflect-metadata';

import type { FrontMcpContext } from '@frontmcp/sdk';
import { createStorage, StorageNotSupportedError } from '@frontmcp/utils';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { DELETE_IF_READ_EQUALS_SCRIPT } from '../providers/remember-key-prefix';
import { ownerIndex } from '../providers/remember-owner-index';
import { RememberRetentionSweep } from '../providers/remember-retention.duty';
import { RememberStorageProvider } from '../providers/remember-storage.provider';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import { RememberQuotaExceededError } from '../remember.errors';
import type { RememberPluginOptions } from '../remember.types';
import { createStore, InMemoryUpstash, upstashStoreOn, type StoreKind } from './fixtures/remember-stores.fixture';

const config = (overrides: Partial<RememberPluginOptions> = {}): RememberPluginOptions =>
  ({
    type: 'memory',
    keyPrefix: 'remember:',
    encryption: { enabled: false },
    skipLegacyPurge: true,
    ...overrides,
  }) as RememberPluginOptions;

const alice = {
  sessionId: 'session-a',
  authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
} as unknown as FrontMcpContext;

const isIndexKey = (key: string) => key.includes(':v2:owner:');

/**
 * `store` as another instance sees it: `before` runs once, just ahead of its first `deleteIfEquals` of a key `which`
 * picks, so another writer lands between the read and the compare-and-delete.
 */
function racing(
  store: RememberStoreInterface,
  which: (key: string) => boolean,
  before: () => Promise<unknown>,
): RememberStoreInterface {
  const compareAndDelete = store.deleteIfEquals?.bind(store);
  if (!compareAndDelete) throw new Error('the store has no deleteIfEquals');
  let ran = false;
  const instance = Object.create(store) as RememberStoreInterface;
  Object.defineProperty(instance, 'deleteIfEquals', {
    value: async (key: string, expected: unknown) => {
      if (!ran && which(key)) {
        ran = true;
        await before();
      }
      return compareAndDelete(key, expected);
    },
  });
  return instance;
}

describe('Remember compare-and-delete', () => {
  describe('the Upstash store', () => {
    it('sends one Lua script through the REST API with the key, the doubled key and the value as stored', async () => {
      const server = new InMemoryUpstash();
      const store = upstashStoreOn(server, 'remember:');
      await store.setValue('remember:v2:draft', { text: 'old' });

      await expect(store.deleteIfEquals('remember:v2:draft', { text: 'new' })).resolves.toBe(false);
      await expect(store.deleteIfEquals('remember:v2:draft', { text: 'old' })).resolves.toBe(true);
      await expect(store.deleteIfEquals('note', 'x')).resolves.toBe(false);

      expect(server.scripts).toEqual([
        {
          script: DELETE_IF_READ_EQUALS_SCRIPT,
          keys: ['remember:v2:draft', 'remember:remember:v2:draft'],
          args: ['{"text":"new"}'],
        },
        {
          script: DELETE_IF_READ_EQUALS_SCRIPT,
          keys: ['remember:v2:draft', 'remember:remember:v2:draft'],
          args: ['{"text":"old"}'],
        },
        { script: DELETE_IF_READ_EQUALS_SCRIPT, keys: ['remember:note'], args: ['"x"'] },
      ]);
      expect(server.entries.size).toBe(0);
    });

    it('compares in Lua before it deletes, and drops a value releases up to 1.9.1 left under the doubled key', () => {
      const [read, compare, deleteBoth, fallBack] = [
        "local current = redis.call('GET', KEYS[1])",
        'if current ~= ARGV[1] then return 0 end',
        "redis.call('DEL', KEYS[1], KEYS[2])",
        "if KEYS[2] and redis.call('GET', KEYS[2]) == ARGV[1] then return redis.call('DEL', KEYS[2]) end",
      ].map((line) => DELETE_IF_READ_EQUALS_SCRIPT.indexOf(line));

      expect([read, compare, deleteBoth, fallBack].every((at) => at >= 0)).toBe(true);
      expect(read).toBeLessThan(compare);
      expect(compare).toBeLessThan(deleteBoth);
      expect(deleteBoth).toBeLessThan(fallBack);
    });

    it('deletes the value getValue read under the doubled key, only while it holds it', async () => {
      const server = new InMemoryUpstash();
      server.entries.set('remember:remember:v2:legacy', '"1.9"');
      const store = upstashStoreOn(server, 'remember:');

      await expect(store.deleteIfEquals('remember:v2:legacy', 'other')).resolves.toBe(false);
      await expect(
        store.deleteIfEquals('remember:v2:legacy', await store.getValue('remember:v2:legacy')),
      ).resolves.toBe(true);
      expect(server.entries.size).toBe(0);
    });
  });

  describe('the generic key-value store', () => {
    it("uses the storage's own compare-and-delete", async () => {
      const root = await createStorage({ type: 'memory' });
      const storage = root.namespace('remember');
      const compareAndDelete = jest.spyOn(storage, 'deleteIfEquals');
      const store = new RememberStorageProvider({ storageInstance: storage, namespace: '' });
      await store.initialize();
      await store.setValue('draft', { text: 'old' });

      await expect(store.deleteIfEquals?.('draft', { text: 'new' })).resolves.toBe(false);
      await expect(store.deleteIfEquals?.('draft', { text: 'old' })).resolves.toBe(true);

      expect(compareAndDelete.mock.calls).toEqual([
        ['draft', '{"text":"new"}'],
        ['draft', '{"text":"old"}'],
      ]);
      await root.disconnect();
    });

    it('has no deleteIfEquals once its storage refuses it, so callers take their read-then-delete path', async () => {
      const root = await createStorage({ type: 'memory' });
      const storage = root.namespace('remember');
      jest
        .spyOn(storage, 'deleteIfEquals')
        .mockRejectedValue(new StorageNotSupportedError('deleteIfEquals', 'cloudflare-kv'));
      const store = new RememberStorageProvider({ storageInstance: storage, namespace: '' });
      await store.initialize();
      await store.setValue('draft', 'old');

      await expect(store.deleteIfEquals?.('draft', 'new')).resolves.toBe(false);

      expect(store.deleteIfEquals).toBeUndefined();
      await expect(store.getValue('draft')).resolves.toBe('old');
      await root.disconnect();
    });

    it('passes other storage failures on', async () => {
      const root = await createStorage({ type: 'memory' });
      const storage = root.namespace('remember');
      jest.spyOn(storage, 'deleteIfEquals').mockRejectedValue(new Error('storage is down'));
      const store = new RememberStorageProvider({ storageInstance: storage, namespace: '' });
      await store.initialize();

      await expect(store.deleteIfEquals?.('draft', 'old')).rejects.toThrow('storage is down');
      expect(store.deleteIfEquals).toBeDefined();
      await root.disconnect();
    });
  });

  describe.each<StoreKind>(['upstash', 'storage', 'memory', 'redis'])('when two writers race (%s store)', (kind) => {
    let now = 1_000_000;

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('keeps a value another writer replaced between the sweep reading it and deleting it', async () => {
      const store = await createStore(kind);
      const writer = new RememberAccessor(store, alice, config());
      await writer.set('draft', 'old');
      now += 120_000;
      const sweeping = racing(
        store,
        (key) => !isIndexKey(key),
        () => writer.set('draft', 'fresh'),
      );

      await new RememberRetentionSweep(sweeping, config({ retention: { session: 60 } })).sweep(now);

      await expect(writer.get('draft')).resolves.toBe('fresh');
      expect([...(await ownerIndex(store, 'remember:', 'user:alice')).values()]).toEqual([
        expect.objectContaining({ key: expect.stringContaining('draft') }),
      ]);
      await store.close();
    });

    it('keeps the index entry of a write another writer finished while a refused write took its own back', async () => {
      const store = await createStore(kind);
      const options = config({ quota: { maxBytes: 400 } });
      const winner = new RememberAccessor(store, alice, options);
      const refused = new RememberAccessor(
        racing(store, isIndexKey, () => winner.set('draft', 'small')),
        alice,
        options,
      );

      await expect(refused.set('draft', 'x'.repeat(1000))).rejects.toBeInstanceOf(RememberQuotaExceededError);

      await expect(winner.get('draft')).resolves.toBe('small');
      expect((await ownerIndex(store, 'remember:', 'user:alice')).size).toBe(1);
      await store.close();
    });
  });
});
