import { createStorage, type NamespacedStorage } from '@frontmcp/utils';

import { UsedAnswers } from '../review/used-answers';

async function storageOf(maxEntries?: number): Promise<NamespacedStorage> {
  const root = await createStorage({ type: 'memory', ...(maxEntries && { memory: { maxEntries } }) });
  return root.namespace('codecall-approvals');
}

/** What Cloudflare KV fails with. */
class KvError extends Error {}

/**
 * Cloudflare KV over what it keeps, with how long it was told to keep each key. `failing` has how many times each
 * operation is to fail; `isShown` whether reads show what was written.
 */
async function kvStorageOf(failing: { get?: number; put?: number; delete?: number } = {}) {
  const kept = new Map<string, string>();
  const ttls: Array<number | undefined> = [];
  const kv = { isShown: true };
  const during = (operation: 'get' | 'put' | 'delete') => {
    const left = failing[operation] ?? 0;
    failing[operation] = left - 1;
    if (left > 0) throw new KvError(`KV ${operation} failed`);
  };
  const namespace = {
    get: async (key: string) => (during('get'), (kv.isShown && kept.get(key)) || null),
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      during('put');
      ttls.push(options?.expirationTtl);
      kept.set(key, value);
    },
    delete: async (key: string) => {
      during('delete');
      kept.delete(key);
    },
    list: async () => ({ keys: [...kept.keys()].map((name) => ({ name })), list_complete: true }),
  };
  const root = await createStorage({ type: 'cloudflare-kv', cloudflareKv: { namespace } });
  return { storage: root.namespace('codecall-approvals'), kept, ttls, kv };
}

const inAnHour = () => Date.now() + 60 * 60_000;

describe('UsedAnswers', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('gives an answer to one of the requests that bring it', async () => {
    const storage = await storageOf();
    const instances = [new UsedAnswers(storage), new UsedAnswers(storage)];

    const claims = await Promise.all([0, 1, 0, 1].map((n) => instances[n].use('question-1', inAnHour())));

    expect(claims.filter((claim) => claim !== undefined)).toEqual([expect.any(String)]);
    expect(await instances[0].use('question-2', inAnHour())).toEqual(expect.any(String));
  });

  it('takes an answer back from the request that used it only', async () => {
    const answers = new UsedAnswers(await storageOf());
    const claim = (await answers.use('question-1', inAnHour())) as string;

    await answers.giveBack('question-1', 'another-claim');
    expect(await answers.use('question-1', inAnHour())).toBeUndefined();

    await answers.giveBack('question-1', claim);
    expect(await answers.use('question-1', inAnHour())).toEqual(expect.any(String));
  });

  it('keeps the note as long as the answer counts', async () => {
    const answers = new UsedAnswers(await storageOf());
    const start = Date.now();
    await answers.use('question-1', start + 60_000);
    const clock = jest.spyOn(Date, 'now');

    clock.mockReturnValue(start + 59_000);
    expect(await answers.use('question-1', start + 60_000)).toBeUndefined();
    clock.mockReturnValue(start + 61_000);
    expect(await answers.use('question-1', start + 120_000)).toEqual(expect.any(String));
  });

  it('fails when the memory store has no room for the note', async () => {
    const storage = await storageOf(1);
    await storage.set('another', 'entry');

    const used = new UsedAnswers(storage).use('question-1', inAnHour());
    await expect(used).rejects.toThrow(RangeError);
    await expect(used).rejects.toThrow('The memory store is full');
  });

  it('notes an answer in a memory store without a limit, whatever else it holds', async () => {
    const storage = await storageOf();
    await storage.mset(Array.from({ length: 10_000 }, (_, n) => ({ key: `entry-${n}`, value: 'kept' })));
    const answers = new UsedAnswers(storage);

    expect(await answers.use('question-1', inAnHour())).toEqual(expect.any(String));
    expect(await answers.use('question-1', inAnHour())).toBeUndefined();
  });

  describe('on Cloudflare KV', () => {
    it('gives an answer to the first request that brings it', async () => {
      const { storage } = await kvStorageOf();
      const instances = [new UsedAnswers(storage), new UsedAnswers(storage)];

      expect(await instances[0].use('question-1', inAnHour())).toEqual(expect.any(String));
      expect(await instances[0].use('question-1', inAnHour())).toBeUndefined();
      expect(await instances[1].use('question-1', inAnHour())).toBeUndefined();
      expect(await instances[1].use('question-2', inAnHour())).toEqual(expect.any(String));
    });

    it('takes an answer back from the request that used it only', async () => {
      const { storage, kept } = await kvStorageOf();
      const answers = new UsedAnswers(storage);
      const claim = (await answers.use('question-1', inAnHour())) as string;

      await answers.giveBack('question-1', 'another-claim');
      expect(await answers.use('question-1', inAnHour())).toBeUndefined();

      await answers.giveBack('question-1', claim);
      expect(kept.size).toBe(0);
      expect(await answers.use('question-1', inAnHour())).toEqual(expect.any(String));
    });

    it('keeps the note as long as the answer counts, and a minute at least', async () => {
      const { storage, ttls } = await kvStorageOf();
      const answers = new UsedAnswers(storage);
      jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);

      await answers.use('question-1', Date.now() + 3_600_000);
      await answers.use('question-2', Date.now() + 5_000);

      expect(ttls).toEqual([3600, 60]);
    });

    it('takes an answer back whose note KV does not show yet', async () => {
      const { storage, kept, kv } = await kvStorageOf();
      const answers = new UsedAnswers(storage);
      kv.isShown = false;
      const claim = (await answers.use('question-1', inAnHour())) as string;
      expect(kept.size).toBe(1);

      await answers.giveBack('question-1', claim);

      expect(kept.size).toBe(0);
    });

    it('tries once more, after a second, when KV refuses to take an answer back', async () => {
      const { storage, kept } = await kvStorageOf({ delete: 1 });
      const answers = new UsedAnswers(storage);
      const claim = (await answers.use('question-1', inAnHour())) as string;
      const start = Date.now();

      await answers.giveBack('question-1', claim);

      expect(kept.size).toBe(0);
      expect(Date.now() - start).toBeGreaterThanOrEqual(1_000);
    });

    it.each(['get', 'put'] as const)('fails when a %s fails', async (operation) => {
      const { storage } = await kvStorageOf({ [operation]: 1 });

      const used = new UsedAnswers(storage).use('question-1', inAnHour());
      await expect(used).rejects.toThrow(KvError);
      await expect(used).rejects.toThrow(`KV ${operation} failed`);
    });
  });
});
