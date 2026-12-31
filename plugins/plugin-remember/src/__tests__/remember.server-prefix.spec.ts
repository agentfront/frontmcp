/**
 * Without a `keyPrefix` of the host, each server keeps its values under a prefix that names it, and reads the values
 * stored under `remember:` before 2.0 until it sets or forgets their key.
 */
import 'reflect-metadata';

import type { FrontMcpContext, RunningTool } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { RememberEraser } from '../providers/remember-eraser.provider';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import { RememberReindex } from '../providers/remember-reindex';
import { RememberRetentionSweep } from '../providers/remember-retention.duty';
import type { RememberServerOptions } from '../remember.types';

let runningTool: RunningTool | undefined;

jest.mock('@frontmcp/sdk', () => ({
  ...jest.requireActual('@frontmcp/sdk'),
  getRunningTool: () => runningTool,
}));

const EARLIER = 'remember:';
const alice = {
  sessionId: 'session-a',
  authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
} as unknown as FrontMcpContext;

const optionsOf = (server: string, extra: object = {}): RememberServerOptions =>
  ({
    type: 'memory',
    keyPrefix: `remember:${server}:`,
    earlierKeyPrefix: EARLIER,
    encryption: { enabled: false },
    skipLegacyPurge: true,
    ...extra,
  }) as RememberServerOptions;

describe('Remember with a prefix per server', () => {
  let store: RememberMemoryProvider;
  let before: RememberAccessor;
  let desk: RememberAccessor;
  let support: RememberAccessor;

  beforeEach(() => {
    jest.useFakeTimers();
    store = new RememberMemoryProvider();
    before = new RememberAccessor(store, alice, {
      ...optionsOf('x'),
      keyPrefix: EARLIER,
      earlierKeyPrefix: undefined,
    } as RememberServerOptions);
    desk = new RememberAccessor(store, alice, optionsOf('desk'));
    support = new RememberAccessor(store, alice, optionsOf('support'));
    runningTool = undefined;
  });

  afterEach(async () => {
    await store.close();
    jest.useRealTimers();
  });

  it.each(['session', 'user', 'tool', 'global'] as const)('keeps the %s values of two servers apart', async (scope) => {
    await desk.set('note', 'of desk', { scope });

    await expect(support.get('note', { scope })).resolves.toBeUndefined();
    await expect(support.knows('note', { scope })).resolves.toBe(false);
    await expect(support.list({ scope })).resolves.toEqual([]);
    await expect(desk.get('note', { scope })).resolves.toBe('of desk');
  });

  describe.each(['session', 'user', 'tool', 'global'] as const)('an earlier %s value', (scope) => {
    beforeEach(async () => {
      await before.set('note', 'earlier', { scope });
    });

    it('is read and listed by each server', async () => {
      for (const server of [desk, support]) {
        await expect(server.get('note', { scope })).resolves.toBe('earlier');
        await expect(server.knows('note', { scope })).resolves.toBe(true);
        await expect(server.list({ scope })).resolves.toEqual(['note']);
      }
    });

    it('gives way to a new one, listed once, and stays as it is for the other server', async () => {
      await desk.set('note', 'new', { scope });

      await expect(desk.get('note', { scope })).resolves.toBe('new');
      await expect(desk.list({ scope })).resolves.toEqual(['note']);
      await expect(support.get('note', { scope })).resolves.toBe('earlier');
    });

    it('does not come back once the server forgot it, or its new value', async () => {
      await support.set('note', 'new', { scope });
      await support.forget('note', { scope });
      await desk.forget('note', { scope });

      for (const server of [desk, support]) {
        await expect(server.get('note', { scope })).resolves.toBeUndefined();
        await expect(server.knows('note', { scope })).resolves.toBe(false);
        await expect(server.list({ scope })).resolves.toEqual([]);
      }
    });

    it('does not come back once its new value expired', async () => {
      await desk.set('note', 'new', { scope, ttl: 60 });
      jest.setSystemTime(Date.now() + 61_000);

      await expect(desk.get('note', { scope })).resolves.toBeUndefined();
      await expect(desk.list({ scope })).resolves.toEqual([]);
    });

    it('is updated under the prefix of the server', async () => {
      await expect(desk.update('note', 'updated', { scope })).resolves.toBe(true);

      await expect(desk.get('note', { scope })).resolves.toBe('updated');
      await expect(support.get('note', { scope })).resolves.toBe('earlier');
    });
  });

  it('forgets an earlier value for good on a store with a default TTL', async () => {
    const withDefaultTtl = new RememberMemoryProvider(undefined, 60);
    await before.set('note', 'earlier', { scope: 'user' });
    for (const key of await store.keys('remember:*')) await withDefaultTtl.setValue(key, await store.getValue(key), 0);
    const accessor = new RememberAccessor(withDefaultTtl, alice, optionsOf('desk', { defaultTTL: 60 }));
    await expect(accessor.get('note', { scope: 'user' })).resolves.toBe('earlier');
    await accessor.forget('note', { scope: 'user' });
    jest.setSystemTime(Date.now() + 365 * 24 * 3600_000);

    await expect(accessor.get('note', { scope: 'user' })).resolves.toBeUndefined();
    await withDefaultTtl.close();
  });

  it('keeps no mark for a key without an earlier value, and one no longer than the earlier value lives', async () => {
    await desk.set('fresh', 'a', { scope: 'user' });
    expect(await store.keys('remember:desk:v2:left:*')).toEqual([]);

    await before.set('note', 'earlier', { scope: 'user', ttl: 60 });
    await desk.forget('note', { scope: 'user' });
    expect(await store.keys('remember:desk:v2:left:*')).toHaveLength(1);
    jest.setSystemTime(Date.now() + 63_000);
    await expect(store.exists((await store.keys('remember:desk:v2:left:*'))[0] ?? 'none')).resolves.toBe(false);
  });

  it('reads what a tool stored in 1.x under its earlier name, until it is forgotten', async () => {
    runningTool = { name: 'notes', fullName: 'notebook:notes' };
    await before.set('note', 'from 1.x', { scope: 'tool' });
    runningTool = { name: 'notes', fullName: 'notebook.notes' };

    await expect(desk.get('note', { scope: 'tool' })).resolves.toBe('from 1.x');
    await expect(desk.list({ scope: 'tool' })).resolves.toEqual(['note']);
    await desk.forget('note', { scope: 'tool' });
    await expect(desk.get('note', { scope: 'tool' })).resolves.toBeUndefined();
    await expect(desk.list({ scope: 'tool' })).resolves.toEqual([]);
    await expect(support.get('note', { scope: 'tool' })).resolves.toBe('from 1.x');
  });

  it("searches the value that get() reads when a tool stored a key under both of its names, and this server's own first", async () => {
    const embedder = { embed: async (texts: string[]) => texts.map(() => [1]) };
    const semantic = { semantic: { embedder } };
    const beforeOptions = { ...optionsOf('x', semantic), keyPrefix: EARLIER, earlierKeyPrefix: undefined };
    const writer = new RememberAccessor(store, alice, beforeOptions as RememberServerOptions, undefined, embedder);
    const reader = new RememberAccessor(store, alice, optionsOf('desk', semantic), undefined, embedder);
    const found = async () => (await reader.search('any', { scope: 'tool' })).map(({ value }) => value);
    runningTool = { name: 'notes', fullName: 'notebook.notes' };
    await writer.set('note', 'current name', { scope: 'tool' });
    runningTool = { name: 'notes', fullName: 'notebook:notes' };
    await writer.set('note', 'from 1.x', { scope: 'tool' });
    runningTool = { name: 'notes', fullName: 'notebook.notes' };

    await expect(reader.get('note', { scope: 'tool' })).resolves.toBe('current name');
    await expect(found()).resolves.toEqual(['current name']);
    await reader.set('note', 'of desk', { scope: 'tool' });
    await expect(found()).resolves.toEqual(['of desk']);
  });

  it('erases the earlier values of a person with the new ones, and the marks', async () => {
    await before.set('note', 'earlier', { scope: 'user' });
    await before.set('draft', 'earlier', { scope: 'session' });
    await desk.set('note', 'new', { scope: 'user' });

    await expect(desk.forgetAll()).resolves.toBe(3);
    await expect(support.get('note', { scope: 'user' })).resolves.toBeUndefined();
    expect((await store.keys('remember:*')).filter((key) => key.includes('alice'))).toEqual([]);
  });

  it('erases its marks for the earlier values that another server erased before', async () => {
    for (const scope of ['session', 'user', 'tool'] as const) {
      await before.set('note', 'earlier', { scope });
      await desk.forget('note', { scope });
    }
    await expect(support.forgetAll()).resolves.toBe(3);
    expect(await store.keys('remember:desk:v2:left:*')).toHaveLength(3);

    await expect(desk.forgetAll()).resolves.toBe(0);
    expect(await store.keys('remember:*')).toEqual([]);
  });

  it('erases its marks of a session that ended, whichever server erases first', async () => {
    await before.set('draft', 'earlier', { scope: 'session' });
    await desk.forget('draft');
    await new RememberEraser(store, optionsOf('support')).eraseSession('session-a');

    await expect(new RememberEraser(store, optionsOf('desk')).eraseSession('session-a')).resolves.toBe(0);
    expect(await store.keys('remember:*')).toEqual([]);
  });

  it('erases the earlier values of a session that ended', async () => {
    await before.set('draft', 'earlier', { scope: 'session' });

    await expect(new RememberEraser(store, optionsOf('desk')).eraseSession('session-a')).resolves.toBe(1);
    await expect(desk.get('draft')).resolves.toBeUndefined();
  });

  it('indexes and sweeps the earlier values too', async () => {
    const options = optionsOf('desk', { retention: { user: 3600 } });
    await before.set('note', 'earlier', { scope: 'user' });

    await expect(new RememberReindex(store, options).reindex()).resolves.toMatchObject({ indexed: 1, complete: true });
    await expect(new RememberRetentionSweep(store, options).sweep(Date.now() + 3_700_000)).resolves.toBe(1);
    await expect(desk.get('note', { scope: 'user' })).resolves.toBeUndefined();
    await expect(new RememberReindex(store, options).reindex()).resolves.toMatchObject({ alreadyDone: true });
  });

  describe('with a quota', () => {
    const bounded = (quota: object, extra: object = {}) =>
      new RememberAccessor(store, alice, optionsOf('desk', { quota, ...extra }));
    const refused = { code: 'REMEMBER_QUOTA_EXCEEDED' };

    /** Values as before the prefixes, with the index entries that a reindex gives them. */
    async function storedEarlier(...keys: string[]): Promise<void> {
      for (const key of keys) await before.set(key, 'earlier', { scope: 'user' });
      await new RememberReindex(store, optionsOf('desk', { quota: { maxEntries: 1 } })).reindex();
    }

    it('counts an earlier value that is still read, and frees its place once it is forgotten', async () => {
      await storedEarlier('note');
      const accessor = bounded({ maxEntries: 1 });

      await expect(accessor.set('other', 'new', { scope: 'user' })).rejects.toMatchObject(refused);
      await expect(accessor.list({ scope: 'user' })).resolves.toEqual(['note']);
      await accessor.forget('note', { scope: 'user' });
      await accessor.set('other', 'new', { scope: 'user' });

      await expect(accessor.list({ scope: 'user' })).resolves.toEqual(['other']);
    });

    it('counts a key once when a new value replaces the earlier one', async () => {
      await storedEarlier('note', 'draft');
      const accessor = bounded({ maxEntries: 2 });

      await accessor.set('note', 'new', { scope: 'user' });
      await accessor.update('note', 'newer', { scope: 'user' });

      await expect(accessor.set('third', 'new', { scope: 'user' })).rejects.toMatchObject(refused);
      await expect(accessor.get('note', { scope: 'user' })).resolves.toBe('newer');
    });

    it('counts the bytes of the earlier values', async () => {
      await storedEarlier('note');
      const [indexKey] = await store.keys('remember:v2:owner:*');
      const { bytes } = JSON.parse(String(await store.getValue(indexKey))) as { bytes: number };

      await expect(bounded({ maxBytes: bytes + 10 }).set('other', 'new', { scope: 'user' })).rejects.toMatchObject(
        refused,
      );
      await expect(bounded({ maxBytes: bytes * 2 + 10 }).set('other', 'new', { scope: 'user' })).resolves.toBeDefined();
    });

    it('does not count an earlier value past its retention', async () => {
      await storedEarlier('note');
      jest.setSystemTime(Date.now() + 61_000);
      const accessor = bounded({ maxEntries: 1 }, { retention: { user: 60 } });

      await expect(accessor.set('other', 'new', { scope: 'user' })).resolves.toBeDefined();
    });

    it('counts what a tool stored in 1.x under its earlier name once, after it is replaced', async () => {
      runningTool = { name: 'notes', fullName: 'notebook:notes' };
      await before.set('note', 'from 1.x', { scope: 'tool' });
      await new RememberReindex(store, optionsOf('desk', { quota: { maxEntries: 1 } })).reindex();
      runningTool = { name: 'notes', fullName: 'notebook.notes' };
      const session = { ...alice, authInfo: { sessionId: 'session-a', clientId: 'anon:a', extra: {} } };
      const accessor = new RememberAccessor(
        store,
        session as unknown as FrontMcpContext,
        optionsOf('desk', { quota: { maxEntries: 1 } }),
      );

      await expect(accessor.set('other', 'new', { scope: 'tool' })).rejects.toMatchObject(refused);
      await expect(accessor.set('note', 'new', { scope: 'tool' })).resolves.toBeDefined();
      await expect(accessor.set('note', 'newer', { scope: 'tool' })).resolves.toBeDefined();
    });

    it('lists the earlier values once a minute, not at each write, and finds what a reindex adds', async () => {
      const accessor = bounded({ maxEntries: 10 });
      const keys = jest.spyOn(store, 'keys');
      const earlierListings = () =>
        keys.mock.calls.filter(([pattern]) => pattern?.includes('remember:v2:owner:')).length;

      for (const key of ['a', 'b', 'c']) await accessor.set(key, 'new', { scope: 'user' });
      expect(earlierListings()).toBe(1);
      expect(keys).toHaveBeenCalledTimes(4);

      await storedEarlier('note');
      keys.mockClear();
      jest.setSystemTime(Date.now() + 60_000);
      await expect(bounded({ maxEntries: 4 }).set('d', 'new', { scope: 'user' })).rejects.toMatchObject(refused);
      expect(earlierListings()).toBe(1);
    });
  });

  it('reads nothing else with a prefix of the host', async () => {
    await before.set('note', 'earlier', { scope: 'user' });
    const own = new RememberAccessor(store, alice, {
      ...optionsOf('desk'),
      earlierKeyPrefix: undefined,
    } as RememberServerOptions);

    await expect(own.get('note', { scope: 'user' })).resolves.toBeUndefined();
    await expect(own.list({ scope: 'user' })).resolves.toEqual([]);
  });
});
