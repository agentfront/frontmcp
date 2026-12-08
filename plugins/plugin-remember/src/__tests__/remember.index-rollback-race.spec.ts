/**
 * A write the quota refuses takes back only its own owner index entry: a write of the same key that another instance
 * finished meanwhile keeps its entry, so the quota, the retention sweep and erasure still see its value.
 */
import type { FrontMcpContext } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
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
  steps: Array<'delete' | 'deleteIfEquals'>,
): RememberStoreInterface {
  const instance = Object.create(store) as RememberMemoryProvider;
  let ran = false;
  for (const step of steps) {
    const original = store[step].bind(store) as (...args: unknown[]) => Promise<unknown>;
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
});
