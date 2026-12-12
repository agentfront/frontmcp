/**
 * A write the quota refuses takes back only its own owner index entry: a write of the same key that another instance
 * finished meanwhile keeps its entry, so the quota, the retention sweep and erasure still see its value.
 */
import type { FrontMcpContext } from '@frontmcp/sdk';

import { INDEX_EXPIRY_MARGIN_SECONDS, RememberAccessor } from '../providers/remember-accessor.provider';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import { ownerIndex } from '../providers/remember-owner-index';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import { RememberQuotaExceededError } from '../remember.errors';
import type { RememberPluginOptions } from '../remember.types';

const config = {
  type: 'memory',
  keyPrefix: 'remember:',
  encryption: { enabled: false },
  skipLegacyPurge: true,
  quota: { maxBytes: 400 },
} as RememberPluginOptions;

const alice = {
  sessionId: 'session-a',
  authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
} as unknown as FrontMcpContext;

const isIndexKey = (key: string) => key.includes(':v2:owner:');

/** The same store as another server instance sees it, running `before` once ahead of its first index rollback. */
function anotherInstance(
  store: RememberMemoryProvider,
  before: () => Promise<unknown>,
  steps: Array<'delete' | 'deleteIfEquals' | 'setIfAbsent' | 'replaceIfEquals'>,
): RememberStoreInterface {
  const instance = Object.create(store) as RememberMemoryProvider;
  let ran = false;
  for (const step of steps) {
    const method = (store as unknown as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>)[step];
    if (!method) continue;
    const original = method.bind(store);
    Object.assign(instance, {
      [step]: async (...args: unknown[]) => {
        if (!ran && isIndexKey(String(args[0]))) {
          ran = true;
          await before();
        }
        return original(...args);
      },
    });
  }
  return instance;
}

describe('Remember index rollback', () => {
  it('keeps the entry of a write another instance finished while a refused write took its entry back', async () => {
    const store = new RememberMemoryProvider();
    const winner = new RememberAccessor(store, alice, config);
    const refused = new RememberAccessor(
      anotherInstance(store, () => winner.set('draft', 'small'), ['delete', 'deleteIfEquals']),
      alice,
      config,
    );

    await expect(refused.set('draft', 'x'.repeat(1000))).rejects.toBeInstanceOf(RememberQuotaExceededError);

    await expect(winner.get('draft')).resolves.toBe('small');
    const index = [...(await ownerIndex(store, 'remember:', 'user:alice')).values()];
    expect(index).toEqual([expect.objectContaining({ key: expect.stringContaining('draft') })]);
    await store.close();
  });

  it('puts back the entry a refused write replaced', async () => {
    const store = new RememberMemoryProvider();
    const accessor = new RememberAccessor(store, alice, config);
    await accessor.set('draft', 'first');
    const [before] = (await ownerIndex(store, 'remember:', 'user:alice')).values();

    await expect(accessor.set('draft', 'x'.repeat(1000))).rejects.toBeInstanceOf(RememberQuotaExceededError);

    expect([...(await ownerIndex(store, 'remember:', 'user:alice')).values()]).toEqual([before]);
    await expect(accessor.get('draft')).resolves.toBe('first');
    await store.close();
  });

  it('runs the writes of one key on one instance one at a time, so a refused one never takes back the other', async () => {
    const store = new RememberMemoryProvider();
    const accessor = new RememberAccessor(store, alice, config);

    const [big, small] = await Promise.allSettled([
      accessor.set('draft', 'x'.repeat(1000)),
      accessor.set('draft', 'small'),
    ]);

    expect(big.status).toBe('rejected');
    expect(small.status).toBe('fulfilled');
    await expect(accessor.get('draft')).resolves.toBe('small');
    expect((await ownerIndex(store, 'remember:', 'user:alice')).size).toBe(1);
    await store.close();
  });

  it('puts back the entry a refused write replaced in one step, so a write of another key never sees the slot free', async () => {
    const store = new RememberMemoryProvider();
    const limits = { ...config, quota: { maxEntries: 1, maxBytes: 400 } } as RememberPluginOptions;
    const other = new RememberAccessor(store, alice, limits);
    await other.set('x', 'first');
    const refused = new RememberAccessor(
      anotherInstance(store, () => other.set('y', 'second').catch(() => undefined), ['setIfAbsent', 'replaceIfEquals']),
      alice,
      limits,
    );

    await expect(refused.set('x', 'x'.repeat(1000))).rejects.toBeInstanceOf(RememberQuotaExceededError);

    await expect(other.get('y')).resolves.toBeUndefined();
    await expect(other.get('x')).resolves.toBe('first');
    expect((await ownerIndex(store, 'remember:', 'user:alice')).size).toBe(1);
    await store.close();
  });

  it('keeps the slot taken while it puts the previous entry back on a store that compares and deletes but cannot replace', async () => {
    const store = new RememberMemoryProvider();
    const limits = { ...config, quota: { maxEntries: 1, maxBytes: 400 } } as RememberPluginOptions;
    const other = new RememberAccessor(store, alice, limits);
    await other.set('x', 'first');
    const [before] = (await ownerIndex(store, 'remember:', 'user:alice')).values();
    const noReplace = Object.create(store) as RememberMemoryProvider;
    Object.assign(noReplace, { replaceIfEquals: undefined });
    let indexWrites = 0;
    let raced = false;
    const otherKeyLands = async (key: string) => {
      if (raced || !isIndexKey(key)) return;
      raced = true;
      await other.set('y', 'second').catch(() => undefined);
    };
    noReplace.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
      if (isIndexKey(key) && ++indexWrites > 1) await otherKeyLands(key);
      return store.setValue(key, value, ttlSeconds);
    };
    noReplace.setIfAbsent = async (key: string, value: unknown, ttlSeconds?: number) => {
      await otherKeyLands(key);
      return store.setIfAbsent(key, value, ttlSeconds);
    };

    await expect(new RememberAccessor(noReplace, alice, limits).set('x', 'x'.repeat(1000))).rejects.toBeInstanceOf(
      RememberQuotaExceededError,
    );

    expect(raced).toBe(true);
    await expect(other.get('y')).resolves.toBeUndefined();
    await expect(other.get('x')).resolves.toBe('first');
    expect([...(await ownerIndex(store, 'remember:', 'user:alice')).values()]).toEqual([before]);
    await store.close();
  });

  it('puts nothing back when its index write never landed and the previous entry was erased meanwhile', async () => {
    const store = new RememberMemoryProvider();
    const accessor = new RememberAccessor(store, alice, config);
    await accessor.set('draft', 'first');
    const plain = Object.create(store) as RememberMemoryProvider;
    Object.assign(plain, { replaceIfEquals: undefined, deleteIfEquals: undefined, setIfAbsent: undefined });
    let failed = false;
    plain.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
      if (failed || !isIndexKey(key)) return store.setValue(key, value, ttlSeconds);
      failed = true;
      await accessor.forget('draft');
      throw new Error('the index write failed');
    };

    await expect(new RememberAccessor(plain, alice, config).set('draft', 'second')).rejects.toThrow(
      'index write failed',
    );

    expect((await ownerIndex(store, 'remember:', 'user:alice')).size).toBe(0);
    await expect(accessor.get('draft')).resolves.toBeUndefined();
    await store.close();
  });

  it('puts back the entry a refused short-TTL write replaced, even when that TTL ran out before the refusal', async () => {
    const store = new RememberMemoryProvider();
    const accessor = new RememberAccessor(store, alice, config);
    await accessor.set('draft', 'first');
    const [before] = (await ownerIndex(store, 'remember:', 'user:alice')).values();
    const instantExpiry = Object.create(store) as RememberMemoryProvider;
    instantExpiry.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
      await store.setValue(key, value, ttlSeconds);
      if (isIndexKey(key) && ttlSeconds !== undefined && ttlSeconds <= 1) await store.delete(key);
    };

    await expect(
      new RememberAccessor(instantExpiry, alice, config).set('draft', 'x'.repeat(1000), { ttl: 1 }),
    ).rejects.toBeInstanceOf(RememberQuotaExceededError);

    expect([...(await ownerIndex(store, 'remember:', 'user:alice')).values()]).toEqual([before]);
    await expect(accessor.get('draft')).resolves.toBe('first');
    await store.close();
  });

  it('gives the index entry the TTL of its value plus a margin, and the TTL of its value once the value is written', async () => {
    for (const compares of [true, false]) {
      const store = new RememberMemoryProvider();
      const recording = Object.create(store) as RememberMemoryProvider;
      if (!compares) Object.assign(recording, { replaceIfEquals: undefined });
      const indexTtls: Array<number | undefined> = [];
      recording.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
        if (isIndexKey(key)) indexTtls.push(ttlSeconds);
        await store.setValue(key, value, ttlSeconds);
      };
      if (compares) {
        recording.replaceIfEquals = async (key: string, expected: unknown, value: unknown, ttlSeconds?: number) => {
          if (isIndexKey(key)) indexTtls.push(ttlSeconds);
          return store.replaceIfEquals(key, expected, value, ttlSeconds);
        };
      }

      await new RememberAccessor(recording, alice, config).set('draft', 'small', { ttl: 30 });

      expect(indexTtls).toEqual([30 + INDEX_EXPIRY_MARGIN_SECONDS, 30]);
      expect((await ownerIndex(store, 'remember:', 'user:alice')).size).toBe(1);
      await store.close();
    }
  });

  it('takes back its index entry when the store fails after writing it', async () => {
    const store = new RememberMemoryProvider();
    const limits = { ...config, quota: { maxEntries: 1 } } as RememberPluginOptions;
    const failing = Object.create(store) as RememberMemoryProvider;
    let failed = false;
    failing.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
      await store.setValue(key, value, ttlSeconds);
      if (!failed && isIndexKey(key)) {
        failed = true;
        throw new Error('the legacy key delete failed');
      }
    };

    await expect(new RememberAccessor(failing, alice, limits).set('one', 1)).rejects.toThrow('legacy key delete');

    expect((await ownerIndex(store, 'remember:', 'user:alice')).size).toBe(0);
    await expect(new RememberAccessor(store, alice, limits).set('two', 2)).resolves.toMatchObject({ value: 2 });
    await store.close();
  });
});
