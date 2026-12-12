/**
 * Compare-and-replace on the Upstash store (#1870): one Lua script, sent through the REST API, sets a key only while it
 * holds what was read, so a refused write puts the previous owner index entry back in one step, and a write gives its
 * index entry the value's TTL only while that entry is still its own.
 */
import 'reflect-metadata';

import type { FrontMcpContext } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { REPLACE_IF_READ_EQUALS_SCRIPT } from '../providers/remember-key-prefix';
import { ownerIndex } from '../providers/remember-owner-index';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import type RememberUpstashProvider from '../providers/remember-upstash.provider';
import { RememberQuotaExceededError } from '../remember.errors';
import type { RememberPluginOptions } from '../remember.types';
import { InMemoryUpstash, upstashStoreOn } from './fixtures/remember-stores.fixture';

const config = (overrides: Partial<RememberPluginOptions> = {}): RememberPluginOptions =>
  ({
    type: 'upstash',
    keyPrefix: 'remember:',
    encryption: { enabled: false },
    skipLegacyPurge: true,
    ...overrides,
  }) as RememberPluginOptions;

const alice = {
  sessionId: 'session-a',
  authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
} as unknown as FrontMcpContext;

const isIndexKey = (key: string) => key.includes(':v2:owner:');

/** `store` as another instance sees it: `before` runs once, ahead of its first conditional write of an index key. */
function beforeIndexRollback(store: RememberUpstashProvider, before: () => Promise<unknown>): RememberStoreInterface {
  const instance = Object.create(store) as RememberStoreInterface;
  let ran = false;
  for (const step of ['setIfAbsent', 'replaceIfEquals'] as const) {
    const original = (store as RememberStoreInterface)[step]?.bind(store) as
      | ((...args: unknown[]) => Promise<boolean>)
      | undefined;
    if (!original) continue;
    Object.defineProperty(instance, step, {
      value: async (...args: unknown[]) => {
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

describe('Upstash compare-and-replace', () => {
  it('sends one Lua script with the key, the doubled key, both values as stored and the TTL', async () => {
    const server = new InMemoryUpstash();
    const store = upstashStoreOn(server, 'remember:');
    await store.setValue('remember:v2:draft', { text: 'old' });

    await expect(store.replaceIfEquals('remember:v2:draft', { text: 'other' }, { text: 'new' })).resolves.toBe(false);
    await expect(store.replaceIfEquals('remember:v2:draft', { text: 'old' }, { text: 'new' }, 60)).resolves.toBe(true);
    await expect(store.replaceIfEquals('note', 'a', 'b')).resolves.toBe(false);

    expect(server.scripts).toEqual([
      {
        script: REPLACE_IF_READ_EQUALS_SCRIPT,
        keys: ['remember:v2:draft', 'remember:remember:v2:draft'],
        args: ['{"text":"other"}', '{"text":"new"}', ''],
      },
      {
        script: REPLACE_IF_READ_EQUALS_SCRIPT,
        keys: ['remember:v2:draft', 'remember:remember:v2:draft'],
        args: ['{"text":"old"}', '{"text":"new"}', '60'],
      },
      { script: REPLACE_IF_READ_EQUALS_SCRIPT, keys: ['remember:note'], args: ['"a"', '"b"', ''] },
    ]);
    expect([...server.entries]).toEqual([['remember:v2:draft', '{"text":"new"}']]);
    expect(server.ttls.get('remember:v2:draft')).toBe(60);
  });

  it('compares in Lua before it writes, and drops a value releases up to 1.9.1 left under the doubled key', () => {
    const [read, readDoubled, compare, write, dropDoubled] = [
      "local current = redis.call('GET', KEYS[1])",
      "if not current and KEYS[2] then current = redis.call('GET', KEYS[2]) end",
      'if current ~= ARGV[1] then return 0 end',
      "redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])",
      "if KEYS[2] then redis.call('DEL', KEYS[2]) end",
    ].map((line) => REPLACE_IF_READ_EQUALS_SCRIPT.indexOf(line));

    expect([read, readDoubled, compare, write, dropDoubled].every((at) => at >= 0)).toBe(true);
    expect(read).toBeLessThan(readDoubled);
    expect(readDoubled).toBeLessThan(compare);
    expect(compare).toBeLessThan(write);
    expect(write).toBeLessThan(dropDoubled);
  });

  it('replaces the value getValue read under the doubled key, and moves it to the key', async () => {
    const server = new InMemoryUpstash();
    server.entries.set('remember:remember:v2:legacy', '"1.9"');
    const store = upstashStoreOn(server, 'remember:');

    await expect(store.replaceIfEquals('remember:v2:legacy', 'other', '2.0')).resolves.toBe(false);
    await expect(
      store.replaceIfEquals('remember:v2:legacy', await store.getValue('remember:v2:legacy'), '2.0'),
    ).resolves.toBe(true);

    expect([...server.entries]).toEqual([['remember:v2:legacy', '"2.0"']]);
  });

  it('puts back the entry a refused write replaced in one step, so a write of another key never sees the slot free', async () => {
    const server = new InMemoryUpstash();
    const store = upstashStoreOn(server);
    const limits = config({ quota: { maxEntries: 1, maxBytes: 400 } });
    const other = new RememberAccessor(store, alice, limits);
    await other.set('x', 'first');
    const [before] = (await ownerIndex(store, 'remember:', 'user:alice')).values();
    const refused = new RememberAccessor(
      beforeIndexRollback(store, () => other.set('y', 'second').catch(() => undefined)),
      alice,
      limits,
    );

    await expect(refused.set('x', 'x'.repeat(1000))).rejects.toBeInstanceOf(RememberQuotaExceededError);

    await expect(other.get('y')).resolves.toBeUndefined();
    await expect(other.get('x')).resolves.toBe('first');
    expect([...(await ownerIndex(store, 'remember:', 'user:alice')).values()]).toEqual([before]);
  });

  it("gives the index entry its TTL only while it holds this write's entry, so another instance's later write keeps its own", async () => {
    const server = new InMemoryUpstash();
    const store = upstashStoreOn(server);
    const options = config({ quota: { maxBytes: 400 } });
    const other = new RememberAccessor(store, alice, options);
    const instance = Object.create(store) as RememberStoreInterface;
    const replace = (store as RememberStoreInterface).replaceIfEquals?.bind(store);
    let valueWritten = false;
    let raced = false;
    const otherWriteLands = async (key: string) => {
      if (!valueWritten || raced || !isIndexKey(key)) return;
      raced = true;
      await other.set('draft', 'the later write', { ttl: 3600 });
    };
    instance.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
      await store.setValue(key, value, ttlSeconds);
      if (!isIndexKey(key)) valueWritten = true;
    };
    instance.getValue = async <T>(key: string, defaultValue?: T) => {
      const read = await store.getValue<T>(key, defaultValue);
      await otherWriteLands(key);
      return read;
    };
    if (replace) {
      instance.replaceIfEquals = async (key: string, expected: unknown, value: unknown, ttlSeconds?: number) => {
        await otherWriteLands(key);
        return replace(key, expected, value, ttlSeconds);
      };
    }

    await new RememberAccessor(instance, alice, options).set('draft', 'first', { ttl: 30 });

    expect(raced).toBe(true);
    await expect(other.get('draft')).resolves.toBe('the later write');
    const [[indexKey, entry], ...rest] = await ownerIndex(store, 'remember:', 'user:alice');
    expect(rest).toEqual([]);
    expect(entry.expiresAt).toBeGreaterThan(Date.now() + 60_000);
    expect(server.ttls.get(indexKey)).toBe(3600);
  });
});
