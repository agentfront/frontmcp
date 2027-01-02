/** `encryption.earlierValues`: what Remember does with entries that a version before 2.0.0 wrote, bound to no key. */
import type { FrontMcpContext } from '@frontmcp/sdk';

import { createRememberAccessor, RememberAccessor } from '../providers/remember-accessor.provider';
import { passEarlierEntries } from '../providers/remember-earlier-entries';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import { RememberReindex } from '../providers/remember-reindex';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import { encryptAndSerialize, getKeySourceForScope } from '../remember.crypto';
import type { RememberServerOptions } from '../remember.types';

const SECRET = 'earlier-values-test-key';
const context = {
  sessionId: 'session-1',
  authInfo: { sessionId: 'session-1', clientId: 'client-1', extra: { userId: 'user-1' } },
  flow: { name: 'tool' },
} as unknown as FrontMcpContext;
const PLACE = 'remember:v2:user:user-1:note';
const scope = 'user' as const;
type MemoryServerOptions = Extract<RememberServerOptions, { type: 'memory' }>;

describe('entries of an earlier version', () => {
  let store: RememberMemoryProvider;
  let logger: { warn: jest.Mock; debug: jest.Mock };

  const optionsWith = (options: Partial<MemoryServerOptions> = {}): MemoryServerOptions => ({
    type: 'memory',
    keyPrefix: 'remember:',
    skipLegacyPurge: true,
    ...options,
    encryption: { customKey: SECRET, ...options.encryption },
  });
  const accessorWith = (options?: Partial<MemoryServerOptions>, on: RememberStoreInterface = store) =>
    new RememberAccessor(on, context, optionsWith(options), logger);
  const earlier = (expiresAt?: number) =>
    encryptAndSerialize(
      { value: 'kept', createdAt: Date.now(), updatedAt: Date.now(), expiresAt },
      getKeySourceForScope(scope, { sessionId: 'session-1', userId: 'user-1' }, SECRET),
    );

  beforeEach(() => {
    store = new RememberMemoryProvider();
    logger = { warn: jest.fn(), debug: jest.fn() };
  });

  afterEach(() => store.close());

  const refused = expect.objectContaining({
    code: 'REMEMBER_EARLIER_ENTRY',
    message: expect.stringContaining('rewrite'),
  });

  it('are refused by default, by reads and by the write that would replace one', async () => {
    await store.setValue(PLACE, await earlier());
    const accessor = accessorWith();
    await expect(accessor.get('note', { scope, defaultValue: 'none' })).rejects.toEqual(refused);
    await expect(accessor.getEntry('note', { scope })).rejects.toEqual(refused);
    await expect(accessor.update('note', 'new', { scope })).rejects.toEqual(refused);
    await expect(accessor.set('note', 'new', { scope })).rejects.toEqual(refused);
    expect(await accessor.knows('note', { scope })).toBe(true);
    expect(await accessor.list({ scope })).toEqual(['note']);
    expect(await accessorWith({ encryption: { earlierValues: 'rewrite' } }).get('note', { scope })).toBe('kept');
  });

  it('are replaced after forget(), which removes them', async () => {
    await store.setValue(PLACE, await earlier());
    const accessor = accessorWith();
    await accessor.forget('note', { scope });
    await accessor.set('note', 'new', { scope });
    expect(await accessor.get('note', { scope })).toBe('new');
  });

  it('are refused under the earlier prefix too, until the key is forgotten', async () => {
    await store.setValue(PLACE, await earlier());
    const accessor = accessorWith({ keyPrefix: 'remember:desk:', earlierKeyPrefix: 'remember:' });
    await expect(accessor.get('note', { scope })).rejects.toEqual(refused);
    await expect(accessor.set('note', 'new', { scope })).rejects.toEqual(refused);
    expect(await accessor.list({ scope })).toEqual(['note']);
    await accessor.forget('note', { scope });
    expect(await accessor.get('note', { scope })).toBeUndefined();
    await accessor.set('note', 'new', { scope });
    expect(await accessor.get('note', { scope })).toBe('new');
  });

  it('read as missing in a session, which they end with, and the log says so once per store', async () => {
    const value = { value: 'kept', createdAt: Date.now(), updatedAt: Date.now() };
    const source = getKeySourceForScope('session', { sessionId: 'session-1' }, SECRET);
    await store.setValue('remember:v2:session:session-1:note', await encryptAndSerialize(value, source));
    for (const accessor of [accessorWith(), accessorWith()]) {
      expect(await accessor.get('note')).toBeUndefined();
      expect(await accessor.list()).toEqual([]);
    }
    await accessorWith().set('note', 'new');
    expect(await accessorWith().get('note')).toBe('new');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("set encryption.earlierValues: 'rewrite'"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('forget() gives one up'));
  });

  it('are missing once their deadline passed', async () => {
    await store.setValue(PLACE, await earlier(Date.now() - 1000));
    expect(await accessorWith().get('note', { scope })).toBeUndefined();
    expect(await store.exists(PLACE)).toBe(false);
  });

  describe('the pass over a store', () => {
    const fill = async () => {
      await store.setValue(PLACE, await earlier());
      await store.setValue('remember:v2:user:user-1:other', await earlier(Date.now() + 600_000), 600);
      const source = getKeySourceForScope('global', { sessionId: '' }, SECRET);
      const notice = { value: 'all', createdAt: Date.now(), updatedAt: Date.now() };
      await store.setValue('remember:global:notice', await encryptAndSerialize(notice, source));
      await accessorWith().set('bound', 'x', { scope });
    };

    it('counts them and names their scopes', async () => {
      await fill();
      expect(await passEarlierEntries(store, optionsWith(), logger)).toEqual({ user: 2, global: 1 });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('user 2, global 1'));
      logger.warn.mockClear();
      await store.delete(PLACE);
    });

    it("binds them all with 'rewrite', so the next start needs no option", async () => {
      await fill();
      await passEarlierEntries(store, optionsWith({ encryption: { earlierValues: 'rewrite' } }), logger);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('bound the following entries'));
      expect(await accessorWith().get('note', { scope })).toBe('kept');
      expect(await accessorWith().get('notice', { scope: 'global' })).toBe('all');
      logger.warn.mockClear();
      expect(await passEarlierEntries(store, optionsWith(), logger)).toEqual({});
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("keeps 'rewrite' advised while an entry could not be bound", async () => {
      await fill();
      const rewriting = optionsWith({ encryption: { earlierValues: 'rewrite' } });
      const done = "Remove encryption.earlierValues: 'rewrite' now.";
      jest.spyOn(store, 'replaceIfEquals').mockRejectedValueOnce(new Error('disk full'));
      await passEarlierEntries(store, rewriting, logger);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('1 of them could not be bound'));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining(done));

      expect(await passEarlierEntries(store, rewriting, logger)).toEqual({ user: 1 });
      expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining(done));
    });

    it('counts a store where it found none once, and again under another earlier prefix', async () => {
      await accessorWith().set('bound', 'x', { scope });
      const keys = jest.spyOn(store, 'keys');
      const setValue = jest.spyOn(store, 'setValue');
      const options = optionsWith({ defaultTTL: 60 });
      expect(await passEarlierEntries(store, options, logger)).toEqual({});
      // The store's own default would end the mark
      expect(setValue).toHaveBeenCalledWith('remember:__bound__', expect.any(String), expect.any(Number));
      expect(setValue.mock.calls[0]?.[2]).toBeGreaterThan(60);
      keys.mockClear();
      expect(await passEarlierEntries(store, options, logger)).toEqual({});
      expect(keys).not.toHaveBeenCalled();

      const renamed = { ...options, earlierKeyPrefix: 'memory:' };
      await store.setValue('memory:v2:user:user-1:note', await earlier());
      expect(await passEarlierEntries(store, renamed, logger)).toEqual({ user: 1 });
    });

    it('runs for each server that shares the store, over the entries under its own prefix', async () => {
      await store.setValue('remember:desk:v2:user:user-1:note', await earlier());
      createRememberAccessor(store, context, optionsWith(), logger);
      createRememberAccessor(store, context, optionsWith({ keyPrefix: 'remember:desk:' }), logger);
      for (let tries = 0; logger.warn.mock.calls.length === 0 && tries < 400; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('user 1'));
    });

    it('runs once per store and server, when its memory is first used', async () => {
      await fill();
      const keys = jest.spyOn(store, 'keys');
      createRememberAccessor(store, context, optionsWith(), logger);
      const calls = keys.mock.calls.length;
      createRememberAccessor(store, context, optionsWith(), logger);
      expect(keys.mock.calls.length).toBe(calls);
      for (let tries = 0; logger.warn.mock.calls.length === 0 && tries < 400; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('user 2, global 1'));
    });
  });

  it("are bound to their key with 'rewrite', and read by later starts without it", async () => {
    await store.setValue(PLACE, await earlier(Date.now() + 600_000), 600);
    expect(await accessorWith({ encryption: { earlierValues: 'rewrite' } }).get('note', { scope })).toBe('kept');
    expect(JSON.parse((await store.getValue<string>(PLACE)) as string)).toMatchObject({ v: 2 });
    expect(await accessorWith().getEntry('note', { scope })).toMatchObject({ value: 'kept' });
  });

  it("are bound with 'rewrite' in a store that cannot compare and replace, unless they changed", async () => {
    const plain: RememberStoreInterface = {
      setValue: (key, value, ttl) => store.setValue(key, value, ttl),
      getValue: (key) => store.getValue(key),
      delete: (key) => store.delete(key),
      exists: (key) => store.exists(key),
      keys: (pattern) => store.keys(pattern),
      close: () => store.close(),
    };
    const rewriting = accessorWith({ encryption: { earlierValues: 'rewrite' } }, plain);
    await store.setValue(PLACE, await earlier());
    expect(await rewriting.get('note', { scope })).toBe('kept');
    expect(JSON.parse((await store.getValue<string>(PLACE)) as string)).toMatchObject({ v: 2 });
  });

  it('a key forgotten under the earlier prefix stays so for as long as the refused entry can live', async () => {
    await store.setValue(PLACE, await earlier(Date.now() + 60_000), 60);
    const options = { keyPrefix: 'remember:desk:', earlierKeyPrefix: 'remember:' };
    const setValue = jest.spyOn(store, 'setValue');
    await accessorWith(options).forget('note', { scope });
    const marks = setValue.mock.calls.filter(([, value]) => value === '1');
    expect(marks).toHaveLength(1);
    expect(marks[0]?.[2]).toBeLessThanOrEqual(62);
  });

  it('are still indexed by reindex, so that quotas, retention and erasure find them', async () => {
    await store.setValue(PLACE, await earlier());
    const reindex = new RememberReindex(store, optionsWith({ quota: { maxEntries: 10 } }));
    expect(await reindex.reindex()).toMatchObject({ indexed: 1, complete: true });
  });
});
