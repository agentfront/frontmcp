/**
 * CloudflareD1StorageAdapter over a D1 database stand-in that runs the adapter's SQL on SQLite (node:sqlite), as D1
 * does, so the conditional statements are checked against a real SQL engine.
 */
import { DatabaseSync } from 'node:sqlite';

import { StorageConfigError, StorageNotSupportedError, StorageOperationError } from '../../errors';
import { createStorage } from '../../factory';
import type { CloudflareD1Database, CloudflareD1PreparedStatement } from '../../types';
import { createGlobMatcher } from '../../utils/pattern';
import { setWorkerBindings } from '../cloudflare-bindings';
import { CloudflareD1StorageAdapter } from '../cloudflare-d1';

interface SqliteD1 extends CloudflareD1Database {
  statements: string[];
  /** The values bound to each of the `statements`. */
  bound: unknown[][];
  planOf(sql: string): string;
}

function sqliteD1(): SqliteD1 {
  const db = new DatabaseSync(':memory:');
  const statements: string[] = [];
  const bound: unknown[][] = [];
  const prepared = (sql: string, values: unknown[] = []): CloudflareD1PreparedStatement => ({
    bind: (...next: unknown[]) => prepared(sql, next),
    first: async <Row>() => {
      statements.push(sql);
      bound.push(values);
      return ((db.prepare(sql).all(...(values as never[]))[0] as Row | undefined) ?? null) as Row | null;
    },
    all: async <Row>() => {
      statements.push(sql);
      bound.push(values);
      return { results: db.prepare(sql).all(...(values as never[])) as Row[] };
    },
    run: async () => {
      statements.push(sql);
      bound.push(values);
      return { meta: { changes: Number(db.prepare(sql).run(...(values as never[])).changes) } };
    },
  });
  return {
    statements,
    bound,
    planOf: (sql) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map(({ detail }) => detail)
        .join('; '),
    prepare: (sql) => prepared(sql),
    batch: async (list) => Promise.all(list.map((statement) => statement.all())),
  };
}

const isSweep = (sql: string) => sql.startsWith('DELETE FROM') && sql.includes('expires_at <= ?');

async function connected(options: ConstructorParameters<typeof CloudflareD1StorageAdapter>[0] = {}) {
  const database = sqliteD1();
  const adapter = new CloudflareD1StorageAdapter({ database, ...options });
  await adapter.connect();
  return { adapter, database };
}

afterEach(() => {
  jest.useRealTimers();
  setWorkerBindings({});
});

describe('CloudflareD1StorageAdapter', () => {
  it('creates its table once, on first use', async () => {
    const { adapter, database } = await connected();
    await adapter.set('a', '1');
    await adapter.get('a');

    expect(
      database.statements.filter((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS "frontmcp_kv"')),
    ).toHaveLength(1);
  });

  it('keeps values with a TTL and stops returning them once expired', async () => {
    const { adapter } = await connected();
    await adapter.set('session', 'row', { ttlSeconds: 60 });
    await adapter.set('kept', 'forever');

    expect(await adapter.get('session')).toBe('row');
    expect(await adapter.ttl('session')).toBe(60);
    expect(await adapter.ttl('kept')).toBe(-1);
    expect(await adapter.ttl('missing')).toBeNull();

    jest.useFakeTimers({ now: Date.now() + 61_000 });
    expect(await adapter.get('session')).toBeNull();
    expect(await adapter.exists('session')).toBe(false);
    expect(await adapter.keys()).toEqual(['kept']);
  });

  it('writes ifNotExists only over a missing or expired key, and ifExists only over a live one', async () => {
    const { adapter } = await connected();
    await adapter.set('slot', 'first', { ifNotExists: true, ttlSeconds: 1 });
    await adapter.set('slot', 'second', { ifNotExists: true });
    await adapter.set('missing', 'value', { ifExists: true });
    expect(await adapter.get('slot')).toBe('first');
    expect(await adapter.exists('missing')).toBe(false);

    jest.useFakeTimers({ now: Date.now() + 2_000 });
    await adapter.set('slot', 'third', { ifNotExists: true });
    await adapter.set('slot', 'fourth', { ifExists: true });
    expect(await adapter.get('slot')).toBe('fourth');
  });

  it('compares before it deletes, expires or replaces, and a replaced value has no TTL', async () => {
    const { adapter } = await connected();
    await adapter.set('task', 'working', { ttlSeconds: 300 });

    expect(await adapter.setIfEquals('task', 'stale', 'completed')).toBe(false);
    expect(await adapter.setIfEquals('task', 'working', 'cancelled')).toBe(true);
    expect(await adapter.ttl('task')).toBe(-1);
    expect(await adapter.expireIfEquals('task', 'working', 30)).toBe(false);
    expect(await adapter.expireIfEquals('task', 'cancelled', 30)).toBe(true);
    expect(await adapter.ttl('task')).toBe(30);
    expect(await adapter.deleteIfEquals('task', 'working')).toBe(false);
    expect(await adapter.deleteIfEquals('task', 'cancelled')).toBe(true);
    expect(await adapter.get('task')).toBeNull();
  });

  it('inserts only where the key is absent or expired, and says whether it did', async () => {
    const { adapter } = await connected();

    expect(await adapter.setIfAbsent('task', 'working', { ttlSeconds: 30 })).toBe(true);
    expect(await adapter.setIfAbsent('task', 'working')).toBe(false);
    expect(await adapter.ttl('task')).toBe(30);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    expect(await adapter.setIfAbsent('task', 'retried')).toBe(true);
    expect(await adapter.get('task')).toBe('retried');
    jest.restoreAllMocks();
  });

  it('gives a replaced value the TTL passed with the compare-and-set', async () => {
    const { adapter } = await connected();
    await adapter.set('task', 'working');

    expect(await adapter.setIfEquals('task', 'working', 'cancelled', { ttlSeconds: 45 })).toBe(true);
    expect(await adapter.ttl('task')).toBe(45);
    expect(await adapter.setIfEquals('task', 'working', 'failed', { ttlSeconds: 45 })).toBe(false);
  });

  it('lets one of many concurrent compare-and-sets win', async () => {
    const { adapter } = await connected();
    await adapter.set('task', 'working');

    const outcomes = await Promise.all(
      ['completed', 'failed', 'cancelled', 'input_required'].map((status) =>
        adapter.setIfEquals('task', 'working', status),
      ),
    );

    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });

  it('counts atomically, keeps the TTL of a live counter and restarts an expired one', async () => {
    const { adapter } = await connected();
    expect(await adapter.incr('hits')).toBe(1);
    expect(await adapter.incrBy('hits', 4)).toBe(5);
    expect(await adapter.decr('hits')).toBe(4);
    expect(await adapter.expire('hits', 10)).toBe(true);
    expect(await adapter.incr('hits')).toBe(5);
    expect(await adapter.ttl('hits')).toBe(10);

    const counts = await Promise.all(Array.from({ length: 20 }, () => adapter.incr('parallel')));
    expect(new Set(counts).size).toBe(20);
    expect(Math.max(...counts)).toBe(20);

    jest.useFakeTimers({ now: Date.now() + 11_000 });
    expect(await adapter.incr('hits')).toBe(1);
    expect(await adapter.ttl('hits')).toBe(-1);
  });

  it('refuses to count a value that is not an integer, or by an amount that is not one', async () => {
    const { adapter } = await connected();
    await adapter.set('text', 'abc');

    await expect(adapter.incr('text')).rejects.toThrow(StorageOperationError);
    await expect(adapter.incrBy('n', 1.5)).rejects.toThrow('amount must be an integer');
    expect(await adapter.get('text')).toBe('abc');
  });

  it('extends a TTL but never shortens it', async () => {
    const { adapter } = await connected();
    await adapter.set('lease', 'held', { ttlSeconds: 100 });

    expect(await adapter.extendTtl('lease', 50)).toBe(false);
    expect(await adapter.extendTtl('lease', 200)).toBe(true);
    expect(await adapter.ttl('lease')).toBe(200);
    expect(await adapter.extendTtl('missing', 10)).toBe(false);
  });

  it('reads, writes and deletes several keys, beyond one statement of keys', async () => {
    const { adapter } = await connected();
    const keys = Array.from({ length: 120 }, (_, index) => `k${index}`);
    await adapter.mset(keys.map((key) => ({ key, value: key.toUpperCase() })));

    const values = await adapter.mget([...keys, 'missing']);
    expect(values[0]).toBe('K0');
    expect(values[119]).toBe('K119');
    expect(values[120]).toBeNull();
    expect(await adapter.mdelete([...keys, 'missing'])).toBe(120);
    expect(await adapter.count()).toBe(0);
  });

  it('lists keys by glob pattern, inside its key prefix', async () => {
    const database = sqliteD1();
    const scoped = new CloudflareD1StorageAdapter({ database, keyPrefix: 'app:' });
    const other = new CloudflareD1StorageAdapter({ database, keyPrefix: 'other:' });
    await scoped.connect();
    await other.connect();
    await scoped.set('user:1', 'a');
    await scoped.set('user:22', 'b');
    await scoped.set('task:1', 'c');
    await other.set('user:3', 'd');

    expect((await scoped.keys('user:*')).sort()).toEqual(['user:1', 'user:22']);
    expect(await scoped.keys('user:?')).toEqual(['user:1']);
    expect(await scoped.count('*')).toBe(3);
    expect(await other.get('user:1')).toBeNull();
  });

  it('deletes only a live key and says whether it did', async () => {
    const { adapter } = await connected();
    await adapter.set('a', '1');

    expect(await adapter.delete('a')).toBe(true);
    expect(await adapter.delete('a')).toBe(false);
  });

  it('reads the Worker binding FRONTMCP_DB when no database is given', async () => {
    const database = sqliteD1();
    setWorkerBindings({ FRONTMCP_DB: database });
    const storage = await createStorage({ type: 'cloudflare-d1' });

    await storage.set('k', 'v');
    expect(await storage.get('k')).toBe('v');
    expect(database.statements.some((sql) => sql.startsWith('INSERT INTO "frontmcp_kv"'))).toBe(true);
  });

  it('names a missing binding', async () => {
    const adapter = new CloudflareD1StorageAdapter({ binding: 'TASKS_DB' });
    await adapter.connect();

    await expect(adapter.get('k')).rejects.toThrow(
      'cloudflare-d1: the Worker has no binding "TASKS_DB". Declare it in wrangler.toml ([[d1_databases]])',
    );
    expect(await adapter.ping()).toBe(false);
  });

  it('quotes the table, so a name that is an SQL keyword works', async () => {
    const { adapter } = await connected({ table: 'order' });
    await adapter.set('a', '1', { ttlSeconds: 60 });

    expect(await adapter.get('a')).toBe('1');
    expect(await adapter.keys()).toEqual(['a']);
  });

  it('lists keys under a prefix with characters outside the basic plane', async () => {
    const { adapter } = await connected({ keyPrefix: '\u{1F600}:' });
    await adapter.set('user:1', 'a');
    await adapter.set('task:1', 'b');

    expect(await adapter.keys('user:*')).toEqual(['user:1']);
  });

  it('lists the keys a pattern matches, whatever characters its prefix ends in', async () => {
    const alphabet = [
      'a',
      'b',
      ':',
      '%',
      '_',
      '\\*',
      '\\?',
      '\u07ff',
      '\ud7ff',
      '\ue000',
      '\uffff',
      '\u{10000}',
      '\u{10ffff}',
    ];
    let seed = 7;
    const below = (limit: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % limit;
    };
    const literal = (length: number) => Array.from({ length }, () => alphabet[below(alphabet.length)]).join('');
    const { adapter } = await connected();
    const keys = new Set(Array.from({ length: 800 }, () => literal(1 + below(4)).replaceAll('\\', '')));
    for (const key of keys) await adapter.set(key, '1');

    for (let round = 0; round < 400; round++) {
      const pattern = literal(below(4)) + ['', '*', '?', '*b', '?*'][below(5)];
      const expected = pattern === '' ? [...keys] : [...keys].filter(createGlobMatcher(pattern));
      expect((await adapter.keys(pattern)).sort()).toEqual(expected.sort());
    }
  });

  it('reads the rows under the prefix of a pattern only, by the primary key', async () => {
    const { adapter, database } = await connected();
    await adapter.keys('q:alice:*');

    const listing = database.statements.filter((sql) => sql.startsWith('SELECT key FROM'));

    expect(listing.map(database.planOf)).toEqual(['SEARCH frontmcp_kv USING PRIMARY KEY (key>? AND key<?)']);
  });

  it.each([
    ['ab', ['ab', 'ac']],
    ['\ud7ff', ['\ud7ff', '\ue000']],
    ['\uffff', ['\uffff', '\u{10000}']],
    ['a\u{10ffff}', ['a\u{10ffff}', 'b']],
    ['\u{10ffff}', ['\u{10ffff}']],
    ['', ['']],
  ])('reads up to the first key after those that start with %j', async (prefix, bounds) => {
    const { adapter, database } = await connected();
    await adapter.keys(`${prefix}*`);

    const listing = database.statements.findIndex((sql) => sql.startsWith('SELECT key FROM'));

    expect(database.bound[listing]).toEqual([...bounds, expect.any(Number)]);
  });

  describe('a write after which expired rows are deleted', () => {
    async function connectedWith(deletion: () => Promise<never>) {
      jest.useFakeTimers();
      const database = sqliteD1();
      const prepare = database.prepare;
      const run = jest.fn(deletion);
      database.prepare = (sql) =>
        isSweep(sql) ? { ...prepare(sql), bind: () => ({ ...prepare(sql), run }) } : prepare(sql);
      const adapter = new CloudflareD1StorageAdapter({ database });
      await adapter.connect();
      return { adapter, run };
    }

    it.each<[string, () => Promise<never>]>([
      ['fails', () => Promise.reject(new Error('D1_ERROR: overloaded'))],
      ['never answers', () => new Promise<never>(() => undefined)],
    ])('is answered within a second when the deletion %s', async (_what, deletion) => {
      const { adapter, run } = await connectedWith(deletion);

      const claims = [adapter.setIfAbsent('slot', 'task-1', { ttlSeconds: 60 })];
      await jest.advanceTimersByTimeAsync(1_000);
      claims.push(adapter.setIfAbsent('slot', 'task-2', { ttlSeconds: 60 }));

      expect(await Promise.all(claims)).toEqual([true, false]);
      expect(await adapter.get('slot')).toBe('task-1');
      expect(run).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('is answered after a deletion that takes less, which a Worker may stop when the request ends', async () => {
      const { adapter } = await connectedWith(
        () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('done late')), 300)),
      );
      let isAnswered = false;
      void adapter.setIfAbsent('slot', 'task-1').then(() => (isAnswered = true));

      await jest.advanceTimersByTimeAsync(299);
      expect(isAnswered).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(isAnswered).toBe(true);
    });
  });

  it('refuses a table name it would have to quote', () => {
    expect(() => new CloudflareD1StorageAdapter({ table: 'kv; DROP TABLE x' })).toThrow(StorageConfigError);
  });

  it('refuses calls before connect and offers no pub/sub', async () => {
    const adapter = new CloudflareD1StorageAdapter({ database: sqliteD1() });

    await expect(adapter.get('k')).rejects.toThrow();
    expect(await adapter.ping()).toBe(false);
    expect(adapter.supportsPubSub()).toBe(false);
    await expect(adapter.publish('c', 'm')).rejects.toThrow(StorageNotSupportedError);
  });

  describe('the rows of expired keys', () => {
    const MINUTE_MS = 60_000;

    const sweepsOf = (database: SqliteD1) => database.statements.filter(isSweep).length;

    const rowsOf = async (database: SqliteD1) => {
      const { results } = await database.prepare('SELECT key FROM "frontmcp_kv" ORDER BY key').all<{ key: string }>();
      return results.map(({ key }) => key);
    };

    it.each<[string, (adapter: CloudflareD1StorageAdapter, key: string) => Promise<unknown>]>([
      ['set', (adapter, key) => adapter.set(key, 'value', { ttlSeconds: 1 })],
      ['setIfAbsent', (adapter, key) => adapter.setIfAbsent(key, 'value', { ttlSeconds: 1 })],
      ['incr and expire', async (adapter, key) => [await adapter.incr(key), await adapter.expire(key, 1)]],
    ])('are deleted from a store that sees only %s', async (_calls, write) => {
      const { adapter, database } = await connected();
      const start = Date.now();
      await write(adapter, 'first');
      await write(adapter, 'second');
      expect(await rowsOf(database)).toEqual(['first', 'second']);

      jest.useFakeTimers({ now: start + MINUTE_MS + 1_000 });
      await write(adapter, 'third');

      expect(await rowsOf(database)).toEqual(['third']);
    });

    it('cost one statement a minute at most, whichever stores of the isolate share the table', async () => {
      const database = sqliteD1();
      const stores = ['jobs:', 'claims:'].map((keyPrefix) => new CloudflareD1StorageAdapter({ database, keyPrefix }));
      const start = Date.now();
      const writeTenTimes = async () => {
        for (let call = 0; call < 10; call++) {
          for (const store of stores) await store.setIfAbsent(`${Date.now()}:${call}`, 'value', { ttlSeconds: 1 });
        }
      };
      for (const store of stores) await store.connect();

      await writeTenTimes();
      expect(sweepsOf(database)).toBe(1);

      jest.useFakeTimers({ now: start + MINUTE_MS + 1_000 });
      await writeTenTimes();
      expect(sweepsOf(database)).toBe(2);
    });

    it('are deleted 1,000 at a time, with each write until none is left, from a table that holds only claims', async () => {
      const { adapter, database } = await connected();
      const start = Date.now();
      for (let claim = 0; claim < 2_500; claim++) await adapter.setIfAbsent(`old-${claim}`, 'token', { ttlSeconds: 1 });
      const sweepsBefore = sweepsOf(database);

      jest.useFakeTimers({ now: start + MINUTE_MS + 1_000 });
      const rowsLeft: number[] = [];
      for (let claim = 0; claim < 5; claim++) {
        await adapter.setIfAbsent(`new-${claim}`, 'token', { ttlSeconds: 60 });
        rowsLeft.push((await rowsOf(database)).filter((key) => key.startsWith('old-')).length);
      }

      expect(rowsLeft).toEqual([1_500, 500, 0, 0, 0]);
      expect(sweepsOf(database) - sweepsBefore).toBe(3);
      const sweep = database.statements.find(isSweep) ?? '';
      expect(database.planOf(sweep)).toContain('USING COVERING INDEX frontmcp_kv_expires_at');
    });

    it('are deleted from each table of a database that holds several', async () => {
      const database = sqliteD1();
      const stores = ['kv_a', 'kv_b'].map((table) => new CloudflareD1StorageAdapter({ database, table }));
      const start = Date.now();
      for (const store of stores) {
        await store.connect();
        await store.setIfAbsent('claim', 'value', { ttlSeconds: 1 });
      }

      jest.useFakeTimers({ now: start + MINUTE_MS + 1_000 });
      for (const store of stores) await store.setIfAbsent('next', 'value');

      for (const table of ['kv_a', 'kv_b']) {
        const { results } = await database.prepare(`SELECT key FROM "${table}"`).all<{ key: string }>();
        expect(results).toEqual([{ key: 'next' }]);
      }
    });
  });
});
