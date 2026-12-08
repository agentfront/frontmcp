/**
 * The memory store keeps at most `maxEntries` entries and `maxBytes` bytes, and removes the least recently
 * used entry first when a new one goes past either limit. An entry counts its key and its value's JSON form.
 */
import 'reflect-metadata';

import { CachePluginConfigurationError } from '../cache.errors';
import CachePlugin from '../cache.plugin';
import type { CachePluginOptions } from '../cache.types';
import CacheMemoryProvider, {
  DEFAULT_MEMORY_CACHE_MAX_BYTES,
  DEFAULT_MEMORY_CACHE_MAX_ENTRIES,
} from '../providers/cache-memory.provider';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

const stores: CacheMemoryProvider[] = [];
const storeWith = (...args: ConstructorParameters<typeof CacheMemoryProvider>) => {
  const store = new CacheMemoryProvider(...args);
  stores.push(store);
  return store;
};

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

async function keptKeys(store: CacheMemoryProvider, keys: string[]): Promise<string[]> {
  const kept: string[] = [];
  for (const key of keys) if (await store.exists(key)) kept.push(key);
  return kept;
}

describe('CacheMemoryProvider limits', () => {
  it('uses 10,000 entries and 64 MiB by default', () => {
    expect(storeWith().getStats()).toEqual({
      entries: 0,
      bytes: 0,
      maxEntries: DEFAULT_MEMORY_CACHE_MAX_ENTRIES,
      maxBytes: DEFAULT_MEMORY_CACHE_MAX_BYTES,
    });
    expect(DEFAULT_MEMORY_CACHE_MAX_ENTRIES).toBe(10_000);
    expect(DEFAULT_MEMORY_CACHE_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  it('keeps the default limit when built with a sweep interval', () => {
    expect(storeWith(30).getStats().maxEntries).toBe(DEFAULT_MEMORY_CACHE_MAX_ENTRIES);
  });

  it('removes the oldest entry when a new one goes past maxEntries', async () => {
    const store = storeWith({ maxEntries: 3 });
    for (const key of ['a', 'b', 'c', 'd']) await store.setValue(key, key, 60);

    expect(await keptKeys(store, ['a', 'b', 'c', 'd'])).toEqual(['b', 'c', 'd']);
    expect(store.getStats().entries).toBe(3);
  });

  it('keeps an entry that was read recently', async () => {
    const store = storeWith({ maxEntries: 3 });
    for (const key of ['a', 'b', 'c']) await store.setValue(key, key);
    await store.getValue('a');
    await store.setValue('d', 'd');

    expect(await keptKeys(store, ['a', 'b', 'c', 'd'])).toEqual(['a', 'c', 'd']);
  });

  it('counts an overwritten key once', async () => {
    const store = storeWith({ maxEntries: 2 });
    await store.setValue('a', 'first');
    await store.setValue('b', 'b');
    await store.setValue('a', 'second');

    expect(await store.getValue('a')).toBe('second');
    expect(await store.getValue('b')).toBe('b');
    expect(store.getStats()).toMatchObject({
      entries: 2,
      bytes: 'a'.length + '"second"'.length + 'b'.length + '"b"'.length,
    });
  });

  it('removes the least recently used entries when the bytes go past maxBytes', async () => {
    const store = storeWith({ maxBytes: 30 });
    await store.setValue('k1', '0123456789');
    await store.setValue('k2', '0123456789');
    await store.setValue('k3', '0123456789');

    expect(await keptKeys(store, ['k1', 'k2', 'k3'])).toEqual(['k2', 'k3']);
    expect(store.getStats().bytes).toBe(2 * ('k1'.length + '"0123456789"'.length));
  });

  it('counts bytes as UTF-8', async () => {
    const store = storeWith();
    await store.setValue('k', 'é€😀');

    expect(store.getStats().bytes).toBe(1 + 2 + 3 + 4 + '""'.length);
  });

  it('counts an unpaired surrogate in a key as three bytes, and the character after it on its own', async () => {
    const store = storeWith({ maxBytes: 6 });
    await store.setValue('\ud800€', 1);

    expect(await store.exists('\ud800€')).toBe(false);
    await store.setValue('\ud800a', 1);
    expect(store.getStats().bytes).toBe(3 + 1 + 1);
  });

  it('keeps nothing for a value with no JSON form, and drops the entry it would replace', async () => {
    const store = storeWith();
    await store.setValue('k', 'earlier');

    await expect(store.setValue('k', undefined)).resolves.toBeUndefined();
    expect(await store.getValue('k')).toBeUndefined();
    expect(store.getStats()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it('does not store a single entry larger than maxBytes, and drops the one it would replace', async () => {
    const store = storeWith({ maxBytes: 16 });
    await store.setValue('big', 'small');
    await store.setValue('big', 'x'.repeat(64));

    expect(await store.exists('big')).toBe(false);
    expect(store.getStats()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it('keeps any number of entries with maxEntries 0 and maxBytes 0', async () => {
    const store = storeWith({ maxEntries: 0, maxBytes: 0 });
    const keys = Array.from({ length: 50 }, (_, index) => `key-${index}`);
    for (const key of keys) await store.setValue(key, 'x'.repeat(1024));

    expect(await keptKeys(store, keys)).toHaveLength(50);
  });

  it('releases the bytes of deleted and expired entries', async () => {
    jest.useFakeTimers();
    try {
      const store = storeWith();
      await store.setValue('kept', 'value');
      await store.setValue('gone', 'value');
      await store.setValue('short', 'value', 1);
      await store.delete('gone');
      jest.advanceTimersByTime(1500);

      expect(store.getStats()).toMatchObject({ entries: 1, bytes: 'kept'.length + '"value"'.length });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([-1, 1.5, Number.NaN])('refuses maxEntries %p', (value) => {
    expect(() => new CacheMemoryProvider({ maxEntries: value })).toThrow(TypeError);
  });
});

describe('CachePlugin memory limits', () => {
  it.each([
    ['maxEntries', -1],
    ['maxBytes', 0.5],
    ['maxEntries', '100'],
  ])('refuses %s %p when the plugin is configured', (name, value) => {
    const options = { type: 'memory', [name]: value } as unknown as CachePluginOptions;

    expect(() => CachePlugin.init(options)).toThrow(CachePluginConfigurationError);
  });

  it('accepts whole numbers, and 0 for no limit', () => {
    expect(() => CachePlugin.init({ type: 'memory', maxEntries: 500, maxBytes: 0 })).not.toThrow();
  });

  it('passes maxEntries and maxBytes to the memory store it builds', () => {
    const [provider] = CachePlugin.dynamicProviders({ type: 'memory', maxEntries: 5, maxBytes: 1024 }) as Array<{
      useFactory: () => CacheMemoryProvider;
    }>;
    const store = provider.useFactory();
    stores.push(store);

    expect(store.getStats()).toMatchObject({ maxEntries: 5, maxBytes: 1024 });
  });
});
