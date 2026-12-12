/**
 * The one-time reindex of values stored before 2.0 (#1846): it writes the owner index entries 1.x never wrote, so
 * quotas count those values, the retention sweep removes them by when they were stored, and erasure by owner finds
 * them. It is safe to run twice, resumes after it stopped, and never replaces an entry a 2.0 write set.
 */
import 'reflect-metadata';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DutyRunContext, FrontMcpContext } from '@frontmcp/sdk';
import { createRootStorage, FileSystemStorageAdapter } from '@frontmcp/utils';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { RememberEraser } from '../providers/remember-eraser.provider';
import { ownerIndex } from '../providers/remember-owner-index';
import { reindexDuty, RememberReindex } from '../providers/remember-reindex';
import { RememberRetentionSweep } from '../providers/remember-retention.duty';
import { RememberStorageProvider } from '../providers/remember-storage.provider';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import { RememberQuotaExceededError } from '../remember.errors';
import RememberPlugin from '../remember.plugin';
import type { RememberPluginOptions } from '../remember.types';
import { createStore, InMemoryUpstash, upstashStoreOn, type StoreKind } from './fixtures/remember-stores.fixture';

const config = (overrides: Partial<RememberPluginOptions> = {}): RememberPluginOptions =>
  ({ type: 'memory', keyPrefix: 'remember:', skipLegacyPurge: true, ...overrides }) as RememberPluginOptions;

function caller(user: string | undefined, session: string | undefined): FrontMcpContext {
  return {
    sessionId: session ?? 'anon:x',
    authInfo: { sessionId: session, clientId: user ?? 'anon:x', extra: user ? { sub: user } : {} },
  } as unknown as FrontMcpContext;
}

const isIndexKey = (key: string) => key.includes(':v2:owner:');

/** Values in the layout 1.x left them: stored, encrypted, with no owner index entry beside them. */
async function seedValuesOf1x(store: RememberStoreInterface): Promise<void> {
  const bob = new RememberAccessor(store, caller(undefined, 'session-b'), config());
  const carol = new RememberAccessor(store, caller('carol', 'session-c'), config());
  await bob.set('draft', 'one');
  await bob.set('note', 'two');
  await bob.set('motd', 'hello', { scope: 'global' });
  await carol.set('theme', 'dark', { scope: 'user' });
  for (const key of (await store.keys('remember:*')).filter(isIndexKey)) await store.delete(key);
}

describe.each<StoreKind>(['memory', 'redis', 'upstash', 'storage'])('Remember reindex (%s store)', (kind) => {
  let store: RememberStoreInterface;
  let now = 1_000_000_000;
  const previousSecret = process.env['REMEMBER_SECRET'];

  beforeAll(() => {
    process.env['REMEMBER_SECRET'] = 'remember-reindex-spec-secret';
  });

  afterAll(() => {
    if (previousSecret === undefined) delete process.env['REMEMBER_SECRET'];
    else process.env['REMEMBER_SECRET'] = previousSecret;
  });

  beforeEach(async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    store = await createStore(kind);
    await seedValuesOf1x(store);
    now += 30_000;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await store.close();
  });

  it('indexes them under the owner their key names, with when they were stored', async () => {
    const options = config({ retention: { session: 3600, user: 3600 } });

    const result = await new RememberReindex(store, options).reindex();

    expect(result).toEqual({ indexed: 3, complete: true, alreadyDone: false });
    const bobIndex = [...(await ownerIndex(store, 'remember:', 'session:session-b')).values()];
    const carolIndex = [...(await ownerIndex(store, 'remember:', 'user:carol')).values()];
    expect(bobIndex).toHaveLength(2);
    expect(carolIndex).toEqual([expect.objectContaining({ scope: 'user', createdAt: now - 30_000 })]);
    expect(bobIndex.every(({ createdAt, bytes }) => createdAt === now - 30_000 && bytes > 0)).toBe(true);
  });

  it('lets the quota count them', async () => {
    const options = config({ quota: { maxEntries: 2 } });
    const bob = new RememberAccessor(store, caller(undefined, 'session-b'), options);

    await new RememberReindex(store, options).reindex();

    await expect(bob.set('third', 'x')).rejects.toBeInstanceOf(RememberQuotaExceededError);
    await expect(bob.get('third')).resolves.toBeUndefined();
  });

  it('lets the retention sweep remove them, counted from when they were stored', async () => {
    const options = config({ retention: { session: 60, user: 60, global: 60 } });
    await new RememberReindex(store, options).reindex();
    now += 31_000;

    const deleted = await new RememberRetentionSweep(store, options).sweep(now);

    expect(deleted).toBe(4);
    expect(await store.keys('remember:v2:*')).toEqual([]);
    expect((await store.keys('remember:global:*')).length).toBe(0);
  });

  it("lets erasure find an owner's values and their index entries", async () => {
    const options = config({ retention: { session: 3600, user: 3600 } });
    await new RememberReindex(store, options).reindex();
    const eraser = new RememberEraser(store, options);

    await expect(eraser.eraseOwner({ sessionId: 'session-b' })).resolves.toBe(2);
    await expect(eraser.eraseOwner({ userId: 'carol' })).resolves.toBe(1);

    expect((await store.keys('remember:*')).filter((key) => key.includes('v2:'))).toEqual([]);
  });

  it('is safe to run twice: the second run reads one key and writes nothing', async () => {
    const reindex = new RememberReindex(store, config({ quota: { maxEntries: 10 } }));
    await reindex.reindex();
    const listed = jest.spyOn(store, 'keys');
    const set = jest.spyOn(store, 'setValue');

    const again = await reindex.reindex();

    expect(again).toEqual({ indexed: 0, complete: true, alreadyDone: true });
    expect(listed).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('resumes after it stopped: the next run indexes what is left and only then records that it ran', async () => {
    const options = config({ quota: { maxEntries: 10 } });
    const controller = new AbortController();
    const getValue = store.getValue.bind(store);
    jest.spyOn(store, 'getValue').mockImplementation(async (key, fallback) => {
      const stored = await getValue(key, fallback);
      if (key.includes(':v2:session:')) controller.abort();
      return stored;
    });

    const stopped = await new RememberReindex(store, options).reindex(controller.signal);
    jest.mocked(store.getValue).mockRestore();
    const resumed = await new RememberReindex(store, options).reindex();

    expect(stopped).toEqual({ indexed: 1, complete: false, alreadyDone: false });
    expect(resumed).toEqual({ indexed: 2, complete: true, alreadyDone: false });
    expect((await store.keys('remember:*')).filter(isIndexKey)).toHaveLength(3);
  });

  it('never replaces the index entry a 2.0 write set', async () => {
    const options = config({ quota: { maxEntries: 10 } });
    await new RememberAccessor(store, caller(undefined, 'session-b'), options).set('draft', 'rewritten');
    const [written] = (await ownerIndex(store, 'remember:', 'session:session-b')).values();

    await new RememberReindex(store, options).reindex();

    const entries = [...(await ownerIndex(store, 'remember:', 'session:session-b')).values()];
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual(written);
  });

  it('runs again for a scope a later configuration indexes', async () => {
    await new RememberReindex(store, config({ retention: { session: 3600 } })).reindex();

    const later = await new RememberReindex(store, config({ retention: { session: 3600, user: 3600 } })).reindex();

    expect(later).toEqual({ indexed: 1, complete: true, alreadyDone: false });
    expect((await ownerIndex(store, 'remember:', 'user:carol')).size).toBe(1);
  });

  it('skips a value it cannot decrypt, as the accessor reads none from it', async () => {
    await store.setValue('remember:v2:session:session-z:broken', 'not an entry');

    const result = await new RememberReindex(store, config({ retention: { session: 3600 } })).reindex();

    expect(result).toEqual({ indexed: 2, complete: true, alreadyDone: false });
    expect((await ownerIndex(store, 'remember:', 'session:session-z')).size).toBe(0);
  });

  it('never lets the session entry it wrote remove what a signed-in user stored over that value later', async () => {
    const options = config({ retention: { session: 60 } });
    await new RememberAccessor(store, caller('carol', 'session-c'), config()).set('draft', 'before 2.0');
    for (const key of (await store.keys('remember:*')).filter(isIndexKey)) await store.delete(key);
    await new RememberReindex(store, options).reindex();
    now += 40_000;
    const carol = new RememberAccessor(store, caller('carol', 'session-c'), options);
    await carol.set('draft', 'after 2.0');
    now += 21_000;

    await new RememberRetentionSweep(store, options).sweep(now);

    await expect(carol.get('draft')).resolves.toBe('after 2.0');
  });

  it('indexes nothing under a configuration with neither quota nor retention', async () => {
    await expect(new RememberReindex(store, config()).reindex()).resolves.toEqual({
      indexed: 0,
      complete: true,
      alreadyDone: true,
    });
  });
});

describe('Remember reindex on a store with no atomic insert', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'remember-reindex-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes no index entry and no marker, and says so, since it could replace an entry a write just set', async () => {
    const storage = createRootStorage(new FileSystemStorageAdapter({ baseDir: dir }));
    await storage.connect();
    const store = new RememberStorageProvider({ storageInstance: storage, namespace: '' });
    await store.initialize();
    await seedValuesOf1x(store);
    const logger = { info: jest.fn(), warn: jest.fn() };

    const result = await new RememberReindex(store, config({ quota: { maxEntries: 10 } }), logger).reindex();

    expect(result).toEqual({ indexed: 0, complete: false, alreadyDone: false });
    expect((await store.keys('remember:*')).filter(isIndexKey)).toEqual([]);
    expect(await store.getValue('remember:__reindex__')).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('setIfAbsent'));
    await storage.disconnect();
  });
});

describe('Remember reindex when the store cannot list its keys', () => {
  it('fails without recording that it ran, so the next run indexes them', async () => {
    const server = new InMemoryUpstash();
    const store = upstashStoreOn(server);
    await seedValuesOf1x(store);
    const options = config({ quota: { maxEntries: 10 } });
    const scan = jest.spyOn(server, 'scan').mockRejectedValue(new Error('SCAN failed'));
    const keys = jest.spyOn(server, 'keys').mockRejectedValue(new Error('KEYS failed'));

    await expect(new RememberReindex(store, options).reindex()).rejects.toThrow('KEYS failed');
    expect(await store.getValue('remember:__reindex__')).toBeUndefined();
    scan.mockRestore();
    keys.mockRestore();

    await expect(new RememberReindex(store, options).reindex()).resolves.toEqual({
      indexed: 3,
      complete: true,
      alreadyDone: false,
    });
  });
});

describe('Remember reindex option', () => {
  const names = (options: object) =>
    RememberPlugin.dynamicProviders(options).map((provider) => (provider as { name?: string }).name);

  it('registers the reindex duty only when reindex is set, and the reindex itself always', () => {
    expect(names({ type: 'memory' })).toContain('remember:reindex');
    expect(names({ type: 'memory' })).not.toContain('remember:reindex-duty');
    expect(names({ type: 'memory', reindex: true })).toContain('remember:reindex-duty');
    expect(names({ type: 'memory', reindex: { every: '1m' } })).toContain('remember:reindex-duty');
  });

  it('runs as a duty that stops when its run is aborted', async () => {
    const store = await createStore('memory');
    await seedValuesOf1x(store);
    const Duty = reindexDuty('1m');
    const duty = new Duty(store, config({ quota: { maxEntries: 10 } }));
    const controller = new AbortController();
    controller.abort();

    await duty.run({ signal: controller.signal } as DutyRunContext);
    expect((await store.keys('remember:*')).filter(isIndexKey)).toEqual([]);
    await duty.run({ signal: new AbortController().signal } as DutyRunContext);
    expect((await store.keys('remember:*')).filter(isIndexKey)).toHaveLength(3);
    await store.close();
  });
});
