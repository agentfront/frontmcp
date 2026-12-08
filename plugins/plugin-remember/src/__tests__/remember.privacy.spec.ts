import { dutyMetadataOf, type FrontMcpContext } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { RememberEraser } from '../providers/remember-eraser.provider';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import { RememberRetentionSweep, retentionSweepDuty } from '../providers/remember-retention.duty';
import { RememberQuotaExceededError } from '../remember.errors';
import RememberPlugin from '../remember.plugin';
import type { RememberPluginOptions } from '../remember.types';
import { createStore, type StoreKind } from './fixtures/remember-stores.fixture';

const config = (overrides: Partial<RememberPluginOptions> = {}): RememberPluginOptions =>
  ({
    type: 'memory',
    keyPrefix: 'remember:',
    encryption: { enabled: false },
    skipLegacyPurge: true,
    ...overrides,
  }) as RememberPluginOptions;

function caller(user: string | undefined, session: string | undefined): FrontMcpContext {
  return {
    sessionId: session ?? 'anon:x',
    authInfo: { sessionId: session, clientId: user ?? 'anon:x', extra: user ? { sub: user } : {} },
  } as unknown as FrontMcpContext;
}

const valueKeys = (keys: string[]) => keys.filter((key) => !key.includes(':v2:owner:'));

describe('Remember privacy (#1635)', () => {
  let store: RememberMemoryProvider;

  beforeEach(() => {
    store = new RememberMemoryProvider();
  });

  afterEach(async () => {
    await store.close();
  });

  describe('erasure', () => {
    it("erases every scope a user stored in, across sessions, and leaves other users' and global values", async () => {
      const aliceA = new RememberAccessor(store, caller('alice', 'session-a'), config());
      const aliceB = new RememberAccessor(store, caller('alice', 'session-b'), config());
      const bob = new RememberAccessor(store, caller('bob', 'session-c'), config());
      await aliceA.set('draft', 'a', { scope: 'session' });
      await aliceB.set('draft', 'b', { scope: 'session' });
      await aliceA.set('theme', 'dark', { scope: 'user' });
      await bob.set('theme', 'light', { scope: 'user' });
      await bob.set('motd', 'hello', { scope: 'global' });

      const erased = await new RememberEraser(store, config()).eraseOwner({ userId: 'alice' });

      expect(erased).toBe(3);
      await expect(aliceA.get('draft')).resolves.toBeUndefined();
      await expect(aliceB.get('draft')).resolves.toBeUndefined();
      await expect(aliceA.get('theme', { scope: 'user' })).resolves.toBeUndefined();
      await expect(bob.get('theme', { scope: 'user' })).resolves.toBe('light');
      await expect(bob.get('motd', { scope: 'global' })).resolves.toBe('hello');
      expect((await store.keys('remember:*')).filter((key) => key.includes('alice'))).toEqual([]);
    });

    it("erases a session's values, tool scope included", async () => {
      const anonymous = new RememberAccessor(store, caller(undefined, 'session-x'), config());
      await anonymous.set('draft', 'x', { scope: 'session' });
      await anonymous.set('step', 2, { scope: 'tool' });

      await expect(new RememberEraser(store, config()).eraseOwner({ sessionId: 'session-x' })).resolves.toBe(2);
      expect(valueKeys(await store.keys('remember:*'))).toEqual([]);
    });

    it('forgetAll() erases only the caller, and one scope when it names one', async () => {
      const alice = new RememberAccessor(store, caller('alice', 'session-a'), config());
      const bob = new RememberAccessor(store, caller('bob', 'session-b'), config());
      await alice.set('draft', 'a');
      await alice.set('theme', 'dark', { scope: 'user' });
      await bob.set('draft', 'b');

      await expect(alice.forgetAll({ scope: 'session' })).resolves.toBe(1);
      await expect(alice.get('theme', { scope: 'user' })).resolves.toBe('dark');
      await expect(alice.forgetAll()).resolves.toBe(1);
      await expect(bob.get('draft')).resolves.toBe('b');
    });

    it('refuses forgetAll() for a caller with neither a user nor a session', async () => {
      const nobody = new RememberAccessor(store, caller(undefined, undefined), config());

      await expect(nobody.forgetAll()).rejects.toThrow(/no caller to erase/);
    });
  });

  describe('quota', () => {
    it('refuses a value past maxEntries, and counts a replaced value once', async () => {
      const alice = new RememberAccessor(store, caller('alice', 'session-a'), config({ quota: { maxEntries: 2 } }));
      await alice.set('one', 1);
      await alice.set('two', 2, { scope: 'user' });
      await alice.set('one', 11);

      await expect(alice.set('three', 3)).rejects.toBeInstanceOf(RememberQuotaExceededError);
      await alice.forget('one');
      await expect(alice.set('three', 3)).resolves.toMatchObject({ value: 3 });
    });

    it('refuses a value past maxBytes with REMEMBER_QUOTA_EXCEEDED', async () => {
      const alice = new RememberAccessor(store, caller('alice', 'session-a'), config({ quota: { maxBytes: 200 } }));

      await expect(alice.set('big', 'x'.repeat(500))).rejects.toMatchObject({
        code: 'REMEMBER_QUOTA_EXCEEDED',
        limit: 'maxBytes',
      });
    });

    it('lets parallel writers past maxEntries no further than the limit, and leaves no orphan index entry', async () => {
      const alice = new RememberAccessor(store, caller('alice', 'session-a'), config({ quota: { maxEntries: 5 } }));

      const results = await Promise.allSettled(Array.from({ length: 10 }, (_, n) => alice.set(`k${n}`, n)));

      const stored = valueKeys(await store.keys('remember:*'));
      const indexed = (await store.keys('remember:*')).filter((key) => key.includes(':v2:owner:'));
      expect(stored.length).toBeLessThanOrEqual(5);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(stored.length);
      expect(indexed).toHaveLength(stored.length);
      results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .forEach((result) => expect(result.reason).toBeInstanceOf(RememberQuotaExceededError));
    });

    it('writes the index entry before the value, and puts the replaced entry back when the value write fails', async () => {
      const alice = new RememberAccessor(store, caller('alice', 'session-a'), config({ quota: { maxEntries: 5 } }));
      await alice.set('one', 1);
      const [indexKey] = (await store.keys('remember:*')).filter((key) => key.includes(':v2:owner:'));
      const indexBefore = await store.getValue(indexKey);
      const writes: string[] = [];
      const setValue = store.setValue.bind(store);
      jest.spyOn(store, 'setValue').mockImplementation(async (key, value, ttl) => {
        writes.push(key.includes(':v2:owner:') ? 'index' : 'value');
        if (!key.includes(':v2:owner:')) throw new Error('store unavailable');
        return setValue(key, value, ttl);
      });

      await expect(alice.set('one', 'x'.repeat(100))).rejects.toThrow('store unavailable');
      await expect(alice.set('two', 2)).rejects.toThrow('store unavailable');

      expect(writes.slice(0, 2)).toEqual(['index', 'value']);
      await expect(store.getValue(indexKey)).resolves.toEqual(indexBefore);
      expect((await store.keys('remember:*')).filter((key) => key.includes(':v2:owner:'))).toEqual([indexKey]);
      jest.restoreAllMocks();
      await expect(alice.get('one')).resolves.toBe(1);
    });

    it('keeps quotas per owner', async () => {
      const options = config({ quota: { maxEntries: 1 } });
      await new RememberAccessor(store, caller('alice', 'session-a'), options).set('one', 1);

      await expect(
        new RememberAccessor(store, caller('bob', 'session-b'), options).set('one', 1),
      ).resolves.toBeDefined();
    });
  });

  describe('retention', () => {
    let now = 1_000_000;

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('reads a value past its scope retention as missing, whatever its TTL', async () => {
      const alice = new RememberAccessor(store, caller('alice', 'session-a'), config({ retention: { session: 60 } }));
      await alice.set('draft', 'a', { ttl: 3600 });

      now += 61_000;

      await expect(alice.get('draft')).resolves.toBeUndefined();
    });

    it('sweeps the values past retention, as the duty does, and keeps the others', async () => {
      const options = config({ retention: { session: 60, global: 600 } });
      const alice = new RememberAccessor(store, caller('alice', 'session-a'), options);
      await alice.set('draft', 'a');
      await alice.set('motd', 'hi', { scope: 'global' });
      await alice.set('theme', 'dark', { scope: 'user' });

      const deleted = await new RememberRetentionSweep(store, options).sweep(now + 61_000);

      expect(deleted).toBe(1);
      expect(valueKeys(await store.keys('remember:*')).sort()).toEqual([
        'remember:global:motd',
        expect.stringContaining('remember:v2:user:'),
      ]);
    });

    it.each<StoreKind>(['memory', 'redis'])(
      'keeps a value a concurrent set() replaced after the sweep read its index (%s store)',
      async (kind) => {
        const raceStore = await createStore(kind);
        const options = config({ retention: { session: 3600 } });
        const alice = new RememberAccessor(raceStore, caller('alice', 'session-a'), options);
        await alice.set('draft', 'old');
        now += 120_000;
        const sweep = new RememberRetentionSweep(raceStore, config({ retention: { session: 60 } }));

        for (const replaceAfterIndexRead of [1, 2]) {
          let indexReads = 0;
          const getValue = raceStore.getValue.bind(raceStore);
          const spy = jest.spyOn(raceStore, 'getValue').mockImplementation(async (key, fallback) => {
            const stored = await getValue(key, fallback);
            if (key.includes(':v2:owner:') && ++indexReads === replaceAfterIndexRead) {
              await alice.set('draft', `fresh-${replaceAfterIndexRead}`);
            }
            return stored;
          });

          await sweep.sweep(now);
          spy.mockRestore();

          await expect(alice.get('draft')).resolves.toBe(`fresh-${replaceAfterIndexRead}`);
          now += 120_000;
        }
        await raceStore.close();
      },
    );

    it('registers the sweep as a duty only when retention is set', () => {
      const names = (options: object) =>
        RememberPlugin.dynamicProviders(options).map((provider) => (provider as { name?: string }).name);

      expect(names({ type: 'memory' })).not.toContain('remember:retention');
      expect(names({ type: 'memory', retention: { session: 60, sweepEvery: '5m' } })).toContain('remember:retention');
      expect(dutyMetadataOf(new (retentionSweepDuty('5m'))(store, config()))).toMatchObject({
        name: 'remember-retention',
        everyMs: 300_000,
      });
    });

    it('refuses a retention or quota that is not a whole number above zero', () => {
      expect(() => new RememberPlugin({ retention: { user: 0 } })).toThrow(/retention.user/);
      expect(() => new RememberPlugin({ quota: { maxBytes: 1.5 } })).toThrow(/quota.maxBytes/);
    });
  });
});

describe.each<StoreKind>(['memory', 'redis', 'storage'])('Remember erasure on the %s store (#1635)', (kind) => {
  it("erases a user's session, user and tool values, encrypted, and nobody else's", async () => {
    const store = await createStore(kind);
    const options = config({ encryption: { enabled: true } });
    const alice = new RememberAccessor(store, caller('alice', 'session-a'), options);
    const bob = new RememberAccessor(store, caller('bob', 'session-b'), options);
    await alice.set('draft', 'a');
    await alice.set('theme', 'dark', { scope: 'user' });
    await bob.set('draft', 'b');

    await expect(new RememberEraser(store, options).eraseOwner({ userId: 'alice' })).resolves.toBe(2);
    await expect(alice.get('draft')).resolves.toBeUndefined();
    await expect(bob.get('draft')).resolves.toBe('b');
    await store.close();
  });
});
