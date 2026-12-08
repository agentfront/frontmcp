/**
 * Every cache provider reads a value back with its type: a string that looks like JSON stays a string, and objects
 * and JSON primitives keep theirs. A plain string stored raw before values were JSON-encoded still reads as a string.
 */
import type { CacheStoreInterface } from '../cache.types';
import CacheMemoryProvider from '../providers/cache-memory.provider';
import CacheRedisProvider from '../providers/cache-redis.provider';
import CacheStorageProvider from '../providers/cache-storage.provider';
import CacheUpstashProvider from '../providers/cache-upstash.provider';

const mockRows = new Map<string, string>();

jest.mock('ioredis', () =>
  jest.fn().mockImplementation(() => ({
    set: jest.fn(async (key: string, value: string) => void mockRows.set(key, value)),
    get: jest.fn(async (key: string) => mockRows.get(key) ?? null),
    del: jest.fn(async (key: string) => Number(mockRows.delete(key))),
    exists: jest.fn(async (key: string) => Number(mockRows.has(key))),
    quit: jest.fn(),
    on: jest.fn(),
  })),
);

jest.mock('@upstash/redis', () => ({
  Redis: jest.fn().mockImplementation(() => ({
    set: jest.fn(async (key: string, value: string) => void mockRows.set(key, value)),
    get: jest.fn(async (key: string) => mockRows.get(key) ?? null),
    del: jest.fn(async (key: string) => Number(mockRows.delete(key))),
    exists: jest.fn(async (key: string) => Number(mockRows.has(key))),
  })),
}));

const providers: Array<[string, () => CacheStoreInterface, string]> = [
  ['memory', () => new CacheMemoryProvider(), ''],
  ['redis', () => new CacheRedisProvider({ type: 'redis', config: { host: 'localhost', port: 6379 } }), ''],
  ['upstash', () => new CacheUpstashProvider({ url: 'https://example.upstash.io', token: 'token' }), 'cache:'],
  ['storage', () => new CacheStorageProvider({ storage: { type: 'memory' } }), 'cache:'],
];

const VALUES: Array<[string, unknown]> = [
  ['a numeric string', '123'],
  ['a boolean string', 'true'],
  ['a JSON object string', '{"a":1}'],
  ['the string null', 'null'],
  ['a plain string', 'hello'],
  ['a number', 123],
  ['a boolean', false],
  ['null', null],
  ['an object', { content: [{ type: 'text', text: '42' }] }],
];

beforeEach(() => mockRows.clear());

describe.each(providers)('the %s cache provider', (_name, create, prefix) => {
  it.each(VALUES)('reads back %s with its type', async (_label, value) => {
    const provider = create();

    await provider.setValue('k', value, 60);

    expect(await provider.getValue('k', 'missing')).toEqual(value);
  });

  if (_name === 'redis' || _name === 'upstash') {
    it('reads a plain string stored raw before values were JSON-encoded as that string', async () => {
      const provider = create();
      mockRows.set(`${prefix}legacy`, 'kept as written');

      expect(await provider.getValue('legacy')).toBe('kept as written');
    });
  }
});
