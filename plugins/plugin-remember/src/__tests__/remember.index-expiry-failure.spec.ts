/**
 * A write whose index entry fails to get its TTL after the value was written (#1870): the value stays stored and the
 * write succeeds with a warning, as its entry already describes it; the entry was written with the value's TTL plus a
 * margin, so it still expires, at most that margin after the value.
 */
import 'reflect-metadata';

import type { FrontMcpContext } from '@frontmcp/sdk';

import { INDEX_EXPIRY_MARGIN_SECONDS, RememberAccessor } from '../providers/remember-accessor.provider';
import { ownerIndex } from '../providers/remember-owner-index';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import type { RememberPluginOptions } from '../remember.types';
import { createStore, InMemoryUpstash, upstashStoreOn, type StoreKind } from './fixtures/remember-stores.fixture';

const config = {
  type: 'memory',
  keyPrefix: 'remember:',
  encryption: { enabled: false },
  skipLegacyPurge: true,
  quota: { maxEntries: 10 },
} as RememberPluginOptions;

const alice = {
  sessionId: 'session-a',
  authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
} as unknown as FrontMcpContext;

const isIndexKey = (key: string) => key.includes(':v2:owner:');

/** `store` failing every read or write of an index key once a value was written, as a store that went down would. */
function failingAfterValueWrite(store: RememberStoreInterface): RememberStoreInterface {
  const instance = Object.create(store) as RememberStoreInterface;
  const replace = store.replaceIfEquals?.bind(store);
  let valueWritten = false;
  const failOnIndex = (key: string) => {
    if (valueWritten && isIndexKey(key)) throw new Error('the store is down');
  };
  instance.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
    failOnIndex(key);
    await store.setValue(key, value, ttlSeconds);
    if (!isIndexKey(key)) valueWritten = true;
  };
  instance.getValue = async <T>(key: string, defaultValue?: T) => {
    failOnIndex(key);
    return store.getValue<T>(key, defaultValue);
  };
  if (replace) {
    Object.defineProperty(instance, 'replaceIfEquals', {
      value: async (key: string, expected: unknown, value: unknown, ttlSeconds?: number) => {
        failOnIndex(key);
        return replace(key, expected, value, ttlSeconds);
      },
    });
  }
  return instance;
}

describe.each<StoreKind>(['memory', 'redis', 'storage'])('Remember index expiry failure (%s store)', (kind) => {
  let now = 1_000_000;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps the write, warns, and lets the index entry expire at most the margin after its value', async () => {
    const store = await createStore(kind);
    const logger = { warn: jest.fn(), debug: jest.fn() };

    await new RememberAccessor(failingAfterValueWrite(store), alice, config, logger).set('draft', 'kept', { ttl: 30 });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('index entry'));
    const reader = new RememberAccessor(store, alice, config);
    await expect(reader.get('draft')).resolves.toBe('kept');
    const [indexKey] = (await ownerIndex(store, 'remember:', 'user:alice')).keys();
    now += 31_000;
    await expect(reader.get('draft')).resolves.toBeUndefined();
    await expect(store.exists(indexKey)).resolves.toBe(true);
    now += INDEX_EXPIRY_MARGIN_SECONDS * 1000;
    await expect(store.exists(indexKey)).resolves.toBe(false);
    await store.close();
  });
});

describe('Remember index expiry failure (upstash store)', () => {
  it('keeps the write, and the index entry keeps the TTL of its value plus the margin', async () => {
    const server = new InMemoryUpstash();
    const store = upstashStoreOn(server);
    const logger = { warn: jest.fn(), debug: jest.fn() };

    await new RememberAccessor(failingAfterValueWrite(store), alice, config, logger).set('draft', 'kept', { ttl: 30 });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    await expect(new RememberAccessor(store, alice, config).get('draft')).resolves.toBe('kept');
    const [indexKey] = (await ownerIndex(store, 'remember:', 'user:alice')).keys();
    expect(server.ttls.get(indexKey)).toBe(30 + INDEX_EXPIRY_MARGIN_SECONDS);
  });

  it('keeps a value stored with defaultTTL 0 and its index entry both without expiry', async () => {
    const server = new InMemoryUpstash();
    const store = upstashStoreOn(server);
    const noExpiry = { ...config, defaultTTL: 0 } as RememberPluginOptions;

    await new RememberAccessor(failingAfterValueWrite(store), alice, noExpiry).set('draft', 'kept');

    const [indexKey] = (await ownerIndex(store, 'remember:', 'user:alice')).keys();
    const [valueKey] = [...server.entries.keys()].filter((key) => key.endsWith(':draft'));
    expect(server.ttls.has(valueKey)).toBe(true);
    expect(server.ttls.get(valueKey)).toBeUndefined();
    expect(server.ttls.has(indexKey)).toBe(true);
    expect(server.ttls.get(indexKey)).toBeUndefined();
  });
});

describe('Remember index entry of a write that stops before its value is written', () => {
  let now = 1_000_000;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Starts a write of `key` on `store` that stops, as a process would, once its index entry is written. */
  async function stoppedWrite(store: RememberStoreInterface, key: string, ttl: number): Promise<void> {
    const stopping = Object.create(store) as RememberStoreInterface;
    let reachedValueWrite: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (reachedValueWrite = resolve));
    stopping.setValue = async (storageKey: string, value: unknown, ttlSeconds?: number) => {
      if (isIndexKey(storageKey)) return store.setValue(storageKey, value, ttlSeconds);
      reachedValueWrite();
      return new Promise<void>(() => undefined);
    };
    void new RememberAccessor(stopping, alice, config).set(key, 'replacement', { ttl });
    await reached;
  }

  it.each([
    ['no expiry', undefined, 4 * 3600],
    ['a day left', 86_400, 86_400 - 60],
  ])('keeps the replaced value indexed while it lives (%s)', async (_left, previousTtl, laterSeconds) => {
    const store = await createStore('memory');
    const reader = new RememberAccessor(store, alice, config);
    await reader.set('draft', 'previous', previousTtl === undefined ? {} : { ttl: previousTtl });

    await stoppedWrite(store, 'draft', 60);
    now += laterSeconds * 1000;

    await expect(reader.get('draft')).resolves.toBe('previous');
    expect((await ownerIndex(store, 'remember:', 'user:alice')).size).toBe(1);
    await store.close();
  });
});
