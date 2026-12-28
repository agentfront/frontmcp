import { sharedStorageOf, sharedStoreOrMemorySchema, sharedStoreSchema } from '../shared-store.metadata';

const redis = { provider: 'redis' as const, host: 'localhost', port: 6379 };
const sqlite = { path: '/var/lib/app/jobs.sqlite' };

const REDIS_CLIENT_METHODS =
  'get set del exists expire ttl incr decr incrby mget eval scan publish subscribe unsubscribe on removeListener ping ' +
  'quit disconnect duplicate';
const client = Object.fromEntries(REDIS_CLIENT_METHODS.split(' ').map((method) => [method, jest.fn()]));

describe.each([
  ['jobs.store', 'runs'],
  ['idempotency.store', 'results'],
])('sharedStoreOrMemorySchema for %s', (option, kept) => {
  const schema = sharedStoreOrMemorySchema(option, kept);
  const messageOf = (store: unknown) => schema.safeParse(store).error?.issues[0]?.message ?? 'accepted';

  it.each([
    ['false', false],
    ['an empty object', {}],
    ['redis', { redis }],
    ['redis with a key prefix of its own', { redis: { ...redis, keyPrefix: 'app:' } }],
    ['redis and keyPrefix', { redis, keyPrefix: 'app:jobs:' }],
    ['a redis url', { redis: { url: 'redis://localhost:6379' } }],
    ['a redis cluster', { redis: { host: 'cache.internal', tls: true, cluster: true } }],
    ['a redis client', { redis: { client } }],
    ['Upstash', { redis: { provider: 'upstash', url: 'https://eu1.upstash.io', token: 'token' } }],
    ['sqlite', { sqlite }],
    [
      'sqlite with every field',
      { sqlite: { ...sqlite, walMode: true, busyTimeoutMs: 40, ttlCleanupIntervalMs: 1, encryption: { secret: 'k' } } },
    ],
    ['keyPrefix alone, for the top-level store', { keyPrefix: 'app:jobs:' }],
    ['a shared config that also names redis by type', { type: 'redis', redis }],
    ['a shared config that also names sqlite by type', { type: 'sqlite', sqlite }],
    ['D1', { type: 'cloudflare-d1' }],
    ['D1 with its options', { type: 'cloudflare-d1', cloudflareD1: { binding: 'JOBS_DB', table: 'jobs' } }],
    ['a Durable Object', { type: 'cloudflare-durable-object', keyPrefix: 'app:' }],
    [
      'a Durable Object with its options',
      { type: 'cloudflare-durable-object', cloudflareDurableObject: { name: 'j' } },
    ],
  ])('takes %s', (_form, store) => {
    expect(messageOf(store)).toBe('accepted');
  });

  it('keeps the database and the namespace handed to it, not a copy', () => {
    const database = { prepare: jest.fn(), batch: jest.fn() };
    const namespace = { idFromName: jest.fn(), get: jest.fn() };

    const d1 = schema.parse({ type: 'cloudflare-d1', cloudflareD1: { database } });
    const durableObject = schema.parse({ type: 'cloudflare-durable-object', cloudflareDurableObject: { namespace } });

    expect(d1 && d1.cloudflareD1?.database).toBe(database);
    expect(durableObject && durableObject.cloudflareDurableObject?.namespace).toBe(namespace);
  });

  it('refuses a key it does not know, with the keys it has', () => {
    expect(messageOf({ redis, prefix: 'app:' })).toBe(
      `${option} has no key "prefix". ` +
        'Its keys are type, redis, sqlite, cloudflareD1, cloudflareDurableObject, keyPrefix',
    );
    expect(messageOf({ type: 'cloudflare-d1', cloudflareD1: { bindng: 'JOBS_DB' } })).toBe(
      'cloudflareD1 has no key "bindng". Its keys are database, binding, table, keyPrefix',
    );
  });

  it('refuses Cloudflare KV, and names D1 and the Durable Object', () => {
    expect(messageOf({ type: 'cloudflare-kv' })).toBe(
      `${option}.type: Cloudflare KV has no compare-and-set, which this store needs. ` +
        "Use 'cloudflare-d1' or 'cloudflare-durable-object'",
    );
  });

  it("refuses type: 'memory', and names store: false", () => {
    expect(messageOf({ type: 'memory' })).toBe(
      `${option}.type takes no 'memory'. To keep ${kept} in memory, write store: false`,
    );
  });

  it.each(['upstash', 'cloudflare-d2', 7])('refuses type: %j with the types it takes', (type) => {
    expect(messageOf({ type })).toBe(
      `${option}.type: must be one of 'redis', 'sqlite', 'cloudflare-d1', 'cloudflare-durable-object'`,
    );
  });

  it.each([
    [{ redis, sqlite }, 'takes redis or sqlite, not both'],
    [{ type: 'cloudflare-d1', redis }, `.type is 'cloudflare-d1', so ${option} takes no redis`],
    [
      { type: 'cloudflare-d1', cloudflareDurableObject: {} },
      `.type is 'cloudflare-d1', so ${option} takes no cloudflareDurableObject`,
    ],
    [{ cloudflareD1: { binding: 'JOBS_DB' } }, `.cloudflareD1 needs ${option}.type: 'cloudflare-d1'`],
    [{ type: 'redis' }, `.type 'redis' needs ${option}.redis`],
  ])('refuses %j, which does not name one store', (store, message) => {
    expect(messageOf(store)).toContain(message);
  });

  it('refuses a value that is neither false nor an object, with what it takes', () => {
    expect(messageOf('memory')).toBe(
      `${option} must be false (${kept} kept in memory) or an object with redis or sqlite, or on Cloudflare Workers ` +
        "with type: 'cloudflare-d1' or 'cloudflare-durable-object'",
    );
  });
});

describe('sharedStoreSchema', () => {
  it('takes the same stores, without false', () => {
    const schema = sharedStoreSchema('events.store');

    expect(schema.safeParse({ type: 'cloudflare-d1' }).success).toBe(true);
    expect(schema.safeParse(false).success).toBe(false);
    expect(schema.safeParse({ type: 'memory' }).error?.issues[0]?.message).toBe(
      "must be one of 'redis', 'sqlite', 'cloudflare-d1', 'cloudflare-durable-object'",
    );
    expect(schema.safeParse({ redis, sqlite }).error?.issues[0]?.message).toBe(
      'events.store takes redis or sqlite, not both',
    );
  });
});

describe('sharedStorageOf', () => {
  it('gives the storage of D1, a Durable Object and SQLite, and none for Redis or nothing', () => {
    const cloudflareD1 = { binding: 'JOBS_DB' };

    expect(sharedStorageOf({ type: 'cloudflare-d1', cloudflareD1 })).toEqual({ type: 'cloudflare-d1', cloudflareD1 });
    expect(sharedStorageOf({ type: 'cloudflare-durable-object' })).toEqual({ type: 'cloudflare-durable-object' });
    expect(sharedStorageOf({ sqlite })).toEqual({ type: 'sqlite', sqlite });
    expect(sharedStorageOf({ type: 'redis' })).toBeUndefined();
    expect(sharedStorageOf({})).toBeUndefined();
  });
});
