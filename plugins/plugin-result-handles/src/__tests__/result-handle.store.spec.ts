import * as os from 'node:os';
import * as path from 'node:path';

import {
  base64urlEncode,
  createMemoryStorage,
  createStorage,
  encryptAndSerialize,
  hkdfSha256,
  mkdtemp,
  rm,
  type NamespacedStorage,
} from '@frontmcp/utils';

import { createResultHandleStore } from '../result-handle-store.factory';
import {
  addFoldingStore,
  foldingStoresOf,
  ResultHandleStore,
  resultOwnerOf,
  type ResultOwner,
} from '../result-handle.store';

// A test can hand the factory the storage `auto` would pick on a machine with Redis
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual<typeof import('@frontmcp/utils')>('@frontmcp/utils');
  return { ...actual, createStorage: jest.fn(actual.createStorage) };
});

const alice = { session: 'session-1', caller: 'alice' };
const answer = { rows: [1, 2, 3] };

describe('ResultHandleStore', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function memoryStore(ttlSeconds = 60) {
    return createResultHandleStore({ storage: { type: 'memory' }, namespace: 'result-handles', ttlSeconds });
  }

  async function saved(store: ResultHandleStore, owner: ResultOwner): Promise<string> {
    const handle = store.newHandle();
    await store.save(handle, answer, owner);
    return handle;
  }

  it('saves an answer under a random handle that only its owner reads back', async () => {
    const store = await memoryStore();
    const handle = await saved(store, alice);

    expect(handle).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(store.newHandle()).not.toBe(handle);
    expect(await store.read(handle, alice)).toEqual({ value: answer });
  });

  it.each([
    ['another session', { session: 'session-2', caller: 'alice' }],
    ['another caller', { session: 'session-1', caller: 'mallory' }],
    ['an anonymous caller', { session: 'session-1' }],
    ['no session', { caller: 'alice' }],
  ])('reads nothing for %s', async (_, owner) => {
    const store = await memoryStore();
    const handle = await saved(store, alice);
    expect(await store.read(handle, owner)).toBeUndefined();
  });

  it('binds an answer to the caller alone when the call had no session', async () => {
    const store = await memoryStore();
    const handle = await saved(store, { caller: 'alice' });
    expect(await store.read(handle, { caller: 'alice' })).toEqual({ value: answer });
    expect(await store.read(handle, { caller: 'bob' })).toBeUndefined();
  });

  it('reads nothing for an unknown or malformed handle', async () => {
    const store = await memoryStore();
    expect(await store.read('3f1c2a4e-9b7d-4c1e-8f2a-1b2c3d4e5f60', alice)).toBeUndefined();
    expect(await store.read('*', alice)).toBeUndefined();
  });

  it('forgets an answer after its TTL', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
    const store = await memoryStore(2);
    const handle = await saved(store, alice);

    jest.advanceTimersByTime(1000);
    expect(await store.read(handle, alice)).toEqual({ value: answer });
    jest.advanceTimersByTime(1500);
    expect(await store.read(handle, alice)).toBeUndefined();
  });

  async function rootStore() {
    const root = createMemoryStorage();
    await root.connect();
    return { root, store: new ResultHandleStore(root.namespace('result-handles'), 60) };
  }

  it('keeps an answer encrypted, under a key that is not its handle', async () => {
    const { root, store } = await rootStore();
    const handle = await saved(store, alice);

    const keys = await root.keys('*');
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(handle);
    const stored = (await root.get(keys[0])) ?? '';
    expect(stored).not.toContain('rows');
    expect(stored).not.toContain('alice');
    expect(stored).not.toContain('session-1');
  });

  it("keeps each owner's answer under its own key, so another owner looks up a key that holds nothing", async () => {
    const { root, store } = await rootStore();
    const get = jest.spyOn(root.root, 'get');
    const handle = await saved(store, alice);

    await store.read(handle, alice);
    await store.read(handle, { session: 'session-2', caller: 'alice' });
    const [ownKey, otherKey] = get.mock.calls.map(([key]) => key);
    expect(otherKey).not.toBe(ownKey);
    expect(await get.mock.results[1].value).toBeNull();
  });

  it('reads nothing from a record it cannot decrypt', async () => {
    const { root, store } = await rootStore();
    const handle = await saved(store, alice);
    const [key] = await root.keys('*');
    const blob = JSON.parse((await root.get(key)) ?? '{}') as Record<string, string>;

    await root.set(key, JSON.stringify({ ...blob, tag: 'A'.repeat(22) }));
    expect(await store.read(handle, alice)).toBeUndefined();
    await root.set(key, 'not json');
    expect(await store.read(handle, alice)).toBeUndefined();
  });

  it('lists, once each, the stores that folded an answer in a scope', async () => {
    const scope = {};
    const store = await memoryStore();

    expect([...foldingStoresOf(scope)]).toEqual([]);
    addFoldingStore(scope, store);
    addFoldingStore(scope, store);
    expect([...foldingStoresOf(scope)]).toEqual([store]);
    expect([...foldingStoresOf({})]).toEqual([]);
  });

  describe('with slidingTtl', () => {
    it('starts the TTL again on each read, and forgets an answer nobody read for a TTL', async () => {
      jest.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
      const root = createMemoryStorage({ enableSweeper: false });
      await root.connect();
      const store = new ResultHandleStore(root.namespace('result-handles'), 2, { slidingTtl: true });
      const handle = await saved(store, alice);

      jest.advanceTimersByTime(1500);
      expect(await store.read(handle, alice)).toEqual({ value: answer });
      jest.advanceTimersByTime(1500);
      expect(await store.read(handle, alice)).toEqual({ value: answer });
      jest.advanceTimersByTime(2500);
      expect(await store.read(handle, alice)).toBeUndefined();
    });

    it("does not renew the TTL of another owner's lookup", async () => {
      jest.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
      const root = createMemoryStorage({ enableSweeper: false });
      await root.connect();
      const store = new ResultHandleStore(root.namespace('result-handles'), 2, { slidingTtl: true });
      const handle = await saved(store, alice);

      jest.advanceTimersByTime(1500);
      expect(await store.read(handle, { session: 'session-2', caller: 'alice' })).toBeUndefined();
      jest.advanceTimersByTime(1000);
      expect(await store.read(handle, alice)).toBeUndefined();
    });

    it('keeps an answer read in each TTL no longer than maxLifetimeSeconds after it was folded', async () => {
      jest.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
      const root = createMemoryStorage({ enableSweeper: false });
      await root.connect();
      const store = new ResultHandleStore(root.namespace('result-handles'), 2, {
        slidingTtl: true,
        maxLifetimeSeconds: 5,
      });
      const handle = await saved(store, alice);

      for (let read = 0; read < 3; read++) {
        jest.advanceTimersByTime(1500);
        expect(await store.read(handle, alice)).toEqual({ value: answer });
      }
      jest.advanceTimersByTime(1000);
      expect(await store.read(handle, alice)).toBeUndefined();
      expect(await root.keys('*')).toEqual([]);
    });
  });

  describe('with several callers', () => {
    const bob = { session: 'session-2', caller: 'bob' };

    it('drops the oldest answers of the caller that holds the most, not those of another caller', async () => {
      const root = createMemoryStorage();
      await root.connect();
      const store = new ResultHandleStore(root.namespace('result-handles'), 60, { maxStoredAnswers: 3 });
      const alicesAnswer = await saved(store, alice);
      const bobsAnswers: string[] = [];
      for (let index = 0; index < 5; index++) bobsAnswers.push(await saved(store, bob));

      expect(await store.read(alicesAnswer, alice)).toEqual({ value: answer });
      expect(await store.read(bobsAnswers[2], bob)).toBeUndefined();
      expect(await store.read(bobsAnswers[3], bob)).toEqual({ value: answer });
      expect(await store.read(bobsAnswers[4], bob)).toEqual({ value: answer });
    });

    it('on a memory store keeps no more answers than the storage holds, choosing which go itself', async () => {
      const store = await createResultHandleStore({
        storage: { type: 'memory', memory: { maxEntries: 4 } },
        namespace: 'result-handles',
        ttlSeconds: 60,
      });
      const alicesAnswer = await saved(store, alice);
      for (let index = 0; index < 8; index++) await saved(store, bob);

      expect(await store.read(alicesAnswer, alice)).toEqual({ value: answer });
    });

    it('keeps no count of answers on a backend auto picked other than memory, under the memory maxEntries default', async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'result-handles-auto-'));
      const sqlite = await createStorage({ type: 'sqlite', sqlite: { path: path.join(directory, 'handles.sqlite') } });
      jest.mocked(createStorage).mockResolvedValueOnce(sqlite);
      try {
        const store = await createResultHandleStore({
          storage: { type: 'auto', memory: { maxEntries: 2 } },
          namespace: 'result-handles',
          ttlSeconds: 60,
        });
        const handles: string[] = [];
        for (let index = 0; index < 3; index++) handles.push(await saved(store, bob));

        expect(await store.read(handles[0], bob)).toEqual({ value: answer });
      } finally {
        await sqlite.disconnect();
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  describe('with maxStoredBytes', () => {
    const big = (tag: string) => ({ tag, rows: 'x'.repeat(4000) });

    async function storedBytesOf(value: unknown): Promise<number> {
      const { root, store } = await rootStore();
      await store.save(store.newHandle(), value, alice);
      const [key] = await root.keys('*');
      return ((await root.get(key)) ?? '').length;
    }

    async function budgetStore(answers: number, ttlSeconds = 60) {
      const bytes = await storedBytesOf(big('a'));
      const root = createMemoryStorage({ enableSweeper: false });
      await root.connect();
      const storage = root.namespace('result-handles');
      const store = new ResultHandleStore(storage, ttlSeconds, {
        maxStoredBytes: Math.floor(bytes * (answers + 0.5)),
      });
      return { root, storage, store };
    }

    async function keep(store: ResultHandleStore, tag: string): Promise<string> {
      const handle = store.newHandle();
      await store.save(handle, big(tag), alice);
      return handle;
    }

    it("drops the answers of the caller that holds the most bytes, keeping another caller's", async () => {
      const { store } = await budgetStore(3);
      const bob = { session: 'session-2', caller: 'bob' };
      const alicesAnswer = await keep(store, 'alice');
      const bobsAnswers: string[] = [];
      for (let index = 0; index < 4; index++) {
        const handle = store.newHandle();
        await store.save(handle, big(`bob-${index}`), bob);
        bobsAnswers.push(handle);
      }

      expect(await store.read(alicesAnswer, alice)).toEqual({ value: big('alice') });
      expect(await store.read(bobsAnswers[0], bob)).toBeUndefined();
      expect(await store.read(bobsAnswers[3], bob)).toEqual({ value: big('bob-3') });
    });

    it("refuses an answer that alone would be the largest share, instead of dropping a smaller owner's", async () => {
      const { store } = await budgetStore(3);
      const bob = { session: 'session-2', caller: 'bob' };
      const alicesAnswer = await keep(store, 'alice');
      const huge = { tag: 'bob', rows: 'x'.repeat(4000 * 3) };

      await expect(store.save(store.newHandle(), huge, bob)).rejects.toThrow('largest share');

      expect(await store.read(alicesAnswer, alice)).toEqual({ value: big('alice') });
    });

    it('drops the least recently saved or read answers past the budget', async () => {
      const { root, store } = await budgetStore(2);
      const first = await keep(store, 'first');
      const second = await keep(store, 'second');
      expect(await store.read(first, alice)).toBeDefined();

      const third = await keep(store, 'third');
      expect(await root.keys('*')).toHaveLength(2);
      expect(await store.read(second, alice)).toBeUndefined();
      expect(await store.read(first, alice)).toEqual({ value: big('first') });
      expect(await store.read(third, alice)).toEqual({ value: big('third') });
    });

    it('keeps the budget when two saves run at once, the first one still writing', async () => {
      const { root, storage, store } = await budgetStore(1);
      const write = storage.set.bind(storage);
      let release: () => void = () => undefined;
      jest.spyOn(storage, 'set').mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (release = resolve));
        return write(...args);
      });

      const first = store.save(store.newHandle(), big('first'), alice);
      const second = store.newHandle();
      const saving = store.save(second, big('second'), alice);
      await new Promise((resolve) => setImmediate(resolve));
      release();
      await Promise.all([first, saving]);

      expect(await root.keys('*')).toHaveLength(1);
      expect(await store.read(second, alice)).toEqual({ value: big('second') });
    });

    it('keeps counting the answers it could not drop, and counts none it did not keep', async () => {
      const { root, storage, store } = await budgetStore(1);
      const kept = await keep(store, 'kept');
      jest.spyOn(storage, 'mdelete').mockRejectedValueOnce(new Error('storage down'));

      await expect(keep(store, 'refused')).rejects.toThrow('storage down');
      expect(await root.keys('*')).toHaveLength(1);
      const next = await keep(store, 'next');

      expect(await root.keys('*')).toHaveLength(1);
      expect(await store.read(kept, alice)).toBeUndefined();
      expect(await store.read(next, alice)).toEqual({ value: big('next') });
    });

    it('refuses an answer larger than the whole budget, keeping the others', async () => {
      const { root, store } = await budgetStore(1);
      const kept = await keep(store, 'kept');

      await expect(store.save(store.newHandle(), { rows: 'x'.repeat(20_000) }, alice)).rejects.toThrow(
        /^it takes \d+ bytes stored, over maxStoredBytes \(\d+\)$/,
      );
      expect(await root.keys('*')).toHaveLength(1);
      expect(await store.read(kept, alice)).toEqual({ value: big('kept') });
    });

    it('does not count answers whose TTL ran out, though read since', async () => {
      jest.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
      const { store } = await budgetStore(2, 2);
      const expiring = await keep(store, 'expiring');
      jest.advanceTimersByTime(1000);
      const live = await keep(store, 'live');
      expect(await store.read(expiring, alice)).toBeDefined();
      jest.advanceTimersByTime(1500);

      const fresh = await keep(store, 'fresh');
      expect(await store.read(live, alice)).toEqual({ value: big('live') });
      expect(await store.read(fresh, alice)).toEqual({ value: big('fresh') });
    });

    it('does not count an answer the storage failed to keep, or one that left it', async () => {
      const { root, store } = await budgetStore(2);
      jest.spyOn(root.root, 'set').mockRejectedValueOnce(new Error('connection refused'));
      await expect(keep(store, 'failed')).rejects.toThrow('connection refused');
      const gone = await keep(store, 'gone');
      const [key] = await root.keys('*');
      await root.delete(key);
      expect(await store.read(gone, alice)).toBeUndefined();

      const kept = [await keep(store, 'kept-1'), await keep(store, 'kept-2')];
      for (const handle of kept) expect(await store.read(handle, alice)).toBeDefined();
    });
  });

  it('disconnects its storage at shutdown', async () => {
    const storage = createMemoryStorage();
    const disconnect = jest.spyOn(storage.root, 'disconnect');
    const store = new ResultHandleStore(storage.namespace('result-handles'), 60);

    await store.onShutdown();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('resultOwnerOf', () => {
  const OWN = undefined;
  const PARTNER = 'https://partner.example';
  type ResultCaller = Parameters<typeof resultOwnerOf>[0];
  const callOf = (sub: string, principalIssuer?: string, session?: string, tenant?: string): ResultCaller =>
    ({
      auth: { isAnonymous: false, user: { sub } },
      tryGetContext: () => ({
        verifiedSessionId: session,
        authInfo: { user: { sub }, extra: { principalIssuer, ...(tenant && { tenant }) } },
      }),
    }) as unknown as ResultCaller;

  it('names a caller of the server’s own issuer by its subject', () => {
    expect(resultOwnerOf(callOf('alice', OWN))).toEqual({ caller: 'principal:alice' });
  });

  it('names the same subject from another issuer as another caller', () => {
    expect(resultOwnerOf(callOf('alice', PARTNER)).caller).not.toBe(resultOwnerOf(callOf('alice', OWN)).caller);
    expect(resultOwnerOf(callOf('alice', PARTNER)).caller).not.toBe(
      resultOwnerOf(callOf('alice', 'https://other.example')).caller,
    );
  });

  it('names a caller of a tenant apart from the same subject without one', () => {
    expect(resultOwnerOf(callOf('alice', OWN, undefined, 'acme')).caller).not.toBe(
      resultOwnerOf(callOf('alice', OWN)).caller,
    );
  });

  it('keeps the verified session, and names no caller for an anonymous one', () => {
    expect(resultOwnerOf(callOf('alice', PARTNER, 's-1')).session).toBe('s-1');
    expect(
      resultOwnerOf({ auth: { isAnonymous: true, user: {} }, tryGetContext: () => ({ verifiedSessionId: 's-1' }) }),
    ).toEqual({ session: 's-1' });
  });

  it('names no caller when the request names no principal, whatever the signed-in subject', () => {
    const signedIn = { auth: { isAnonymous: false, user: { sub: 'alice' } } };

    expect(resultOwnerOf({ ...signedIn, tryGetContext: () => undefined })).toEqual({});
    expect(resultOwnerOf({ ...signedIn, tryGetContext: () => ({ verifiedSessionId: 's-1', authInfo: {} }) })).toEqual({
      session: 's-1',
    });
  });

  it('never names a caller of another issuer by its subject alone', () => {
    const partnerWithoutPrincipal = {
      auth: { isAnonymous: false, user: { sub: 'alice' } },
      tryGetContext: () => ({ authInfo: { extra: { principalIssuer: PARTNER } } }),
    } as unknown as ResultCaller;

    expect(resultOwnerOf(partnerWithoutPrincipal).caller).not.toBe(resultOwnerOf(callOf('alice', OWN)).caller);
  });

  it('reads answers only for the same issuer’s caller', async () => {
    const root = createMemoryStorage();
    await root.connect();
    const store = new ResultHandleStore(root.namespace('result-handles'), 60);
    const own = resultOwnerOf(callOf('alice', OWN));
    const handle = store.newHandle();
    await store.save(handle, answer, own);

    expect(await store.read(handle, own)).toEqual({ value: answer });
    expect(await store.read(handle, resultOwnerOf(callOf('alice', PARTNER)))).toBeUndefined();
  });
});

describe('answers saved before callers were named with their issuer', () => {
  const encoder = new TextEncoder();

  /** The storage and AES keys every answer had before: one salt for every owner, `caller` a bare subject. */
  function earlierKeyOf(purpose: 'id' | 'key', handle: string, owner: ResultOwner): Uint8Array {
    const info = encoder.encode(JSON.stringify([purpose, owner.session ?? null, owner.caller ?? null]));
    return hkdfSha256(encoder.encode(handle), encoder.encode('frontmcp-result-handles-v1'), info, 32);
  }

  async function saveAsBefore(storage: NamespacedStorage, handle: string, owner: ResultOwner): Promise<void> {
    const encrypted = encryptAndSerialize({ answer, savedAt: Date.now() }, earlierKeyOf('key', handle, owner));
    await storage.set(base64urlEncode(earlierKeyOf('id', handle, owner)), encrypted);
  }

  async function storeAndStorage(): Promise<{ store: ResultHandleStore; storage: NamespacedStorage }> {
    const root = createMemoryStorage();
    await root.connect();
    const storage = root.namespace('result-handles');
    return { store: new ResultHandleStore(storage, 60), storage };
  }

  it('does not open an answer a subject saved for the caller whose name is that subject now', async () => {
    const { store, storage } = await storeAndStorage();
    const handle = store.newHandle();
    const caller = resultOwnerOf({
      auth: { isAnonymous: false, user: { sub: 'alice' } },
      tryGetContext: () => ({ authInfo: { clientId: 'alice', user: { sub: 'alice' } } }),
    } as unknown as Parameters<typeof resultOwnerOf>[0]);
    // Saved for a user whose subject was the string `principal:alice`
    await saveAsBefore(storage, handle, { caller: 'principal:alice' });

    expect(caller).toEqual({ caller: 'principal:alice' });
    expect(await store.read(handle, caller)).toBeUndefined();
  });

  it('does not open an answer a session and a subject saved for that session and the caller of that name', async () => {
    const { store, storage } = await storeAndStorage();
    const handle = store.newHandle();
    await saveAsBefore(storage, handle, { session: 's-1', caller: 'principal:alice' });

    expect(await store.read(handle, { session: 's-1', caller: 'principal:alice' })).toBeUndefined();
  });

  it('still opens an answer saved before for a session alone', async () => {
    const { store, storage } = await storeAndStorage();
    const handle = store.newHandle();
    await saveAsBefore(storage, handle, { session: 's-1' });

    expect(await store.read(handle, { session: 's-1' })).toEqual({ value: answer });
  });
});
