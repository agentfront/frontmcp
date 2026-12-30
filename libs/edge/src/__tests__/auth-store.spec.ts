import { StorageAuthorizationStore } from '@frontmcp/auth';

import {
  AuthStoreCallError,
  AuthStoreDurableObject,
  DurableObjectStorageAdapter,
  DurableObjectStorageClient,
  type DurableObjectKeyValueStorage,
} from '../auth-store';
import { withAuthTokenStorage } from '../decorated-worker';

/** A Durable Object's `state.storage`, kept in a Map as the runtime keeps it between requests. */
function fakeStorage(): DurableObjectKeyValueStorage & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  return {
    rows,
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    delete: async (key) => rows.delete(key),
    list: async () => new Map([...rows].map(([key, value]) => [key, structuredClone(value)])),
  };
}

/** A namespace binding whose one instance is `durableObject`, reached through a JSON round trip. */
function bindingTo(durableObject: AuthStoreDurableObject) {
  return {
    idFromName: jest.fn((name: string) => name),
    get: jest.fn(() => ({ fetch: (request: Request) => durableObject.fetch(request) })),
  };
}

describe('DurableObjectStorageAdapter', () => {
  it('keeps values with their TTL and drops them once expired', async () => {
    const adapter = new DurableObjectStorageAdapter(fakeStorage());
    await adapter.set('pending:1', 'row', { ttlSeconds: 60 });
    await adapter.set('kept', 'forever');

    expect(await adapter.get('pending:1')).toBe('row');
    expect(await adapter.ttl('pending:1')).toBe(60);
    expect(await adapter.ttl('kept')).toBe(-1);

    jest.useFakeTimers({ now: Date.now() + 61_000 });
    try {
      expect(await adapter.get('pending:1')).toBeNull();
      expect(await adapter.keys('*')).toEqual(['kept']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('honours ifNotExists and ifExists', async () => {
    const adapter = new DurableObjectStorageAdapter(fakeStorage());
    await adapter.set('key', 'first', { ifNotExists: true });
    await adapter.set('key', 'second', { ifNotExists: true });
    await adapter.set('missing', 'value', { ifExists: true });

    expect(await adapter.get('key')).toBe('first');
    expect(await adapter.exists('missing')).toBe(false);
  });

  it('compares before it deletes, expires or replaces', async () => {
    const adapter = new DurableObjectStorageAdapter(fakeStorage());
    await adapter.set('code', 'issued');

    expect(await adapter.deleteIfEquals('code', 'other')).toBe(false);
    expect(await adapter.setIfEquals('code', 'issued', 'rotated')).toBe(true);
    expect(await adapter.expireIfEquals('code', 'rotated', 30)).toBe(true);
    expect(await adapter.deleteIfEquals('code', 'rotated')).toBe(true);
    expect(await adapter.deleteIfEquals('code', 'rotated')).toBe(false);
  });

  it('refuses calls once disconnected, and reports its health with ping', async () => {
    const adapter = new DurableObjectStorageAdapter(fakeStorage());
    expect(await adapter.ping()).toBe(true);

    await adapter.disconnect();
    expect(await adapter.ping()).toBe(false);
    await expect(adapter.get('key')).rejects.toThrow();

    await adapter.connect();
    expect(await adapter.get('key')).toBeNull();
  });

  it('counts and keeps the TTL of a counter', async () => {
    const adapter = new DurableObjectStorageAdapter(fakeStorage());
    await adapter.set('counter', '4', { ttlSeconds: 120 });

    expect(await adapter.incr('counter')).toBe(5);
    expect(await adapter.incrBy('counter', 5)).toBe(10);
    expect(await adapter.decr('counter')).toBe(9);
    expect(await adapter.ttl('counter')).toBe(120);
    await adapter.set('text', 'abc');
    await expect(adapter.incr('text')).rejects.toThrow('not an integer');
    await adapter.set('prefixed', '12abc');
    await expect(adapter.incr('prefixed')).rejects.toThrow('not an integer');
    expect(await adapter.get('prefixed')).toBe('12abc');
    await adapter.set('negative', '-3');
    expect(await adapter.incr('negative')).toBe(-2);
  });

  it('counts a key that mdelete names twice as one deletion', async () => {
    const adapter = new DurableObjectStorageAdapter(fakeStorage());
    await adapter.set('key', 'value');

    expect(await adapter.mdelete(['key', 'key'])).toBe(1);
  });
});

describe('AuthStoreDurableObject alarm', () => {
  it('is armed for the earliest expiry and deletes the expired rows when it runs', async () => {
    const storage = fakeStorage();
    let alarmAt: number | null = null;
    const alarmed = Object.assign(storage, {
      getAlarm: async () => alarmAt,
      setAlarm: async (time: number) => void (alarmAt = time),
    });
    const durableObject = new AuthStoreDurableObject({ storage: alarmed });
    const client = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => ({
      FRONTMCP_AUTH_STORE: bindingTo(durableObject),
    }));
    const start = Date.now();
    jest.useFakeTimers({ now: start });
    try {
      await client.set('pending:1', 'sign-in', { ttlSeconds: 60 });
      await client.set('refresh:1', 'token', { ttlSeconds: 3600 });
      await client.set('code:1', 'code', { ttlSeconds: 120 });
      await client.set('kept', 'forever');
      expect(alarmAt).toBe(start + 60_000);

      jest.setSystemTime(start + 121_000);
      await durableObject.alarm();

      expect([...storage.rows.keys()].sort()).toEqual(['kept', 'refresh:1']);
      expect(alarmAt).toBe(start + 3_600_000);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('AuthStoreDurableObject with more entries than one page', () => {
  /** A storage that lists as Cloudflare's does: in key order, after `startAfter`, at most `limit` entries. */
  function pagedStorage() {
    const storage = fakeStorage();
    const pageSizes: number[] = [];
    const paged: DurableObjectKeyValueStorage = {
      ...storage,
      list: async ({ prefix = '', startAfter, limit = Infinity } = {}) => {
        const keys = [...storage.rows.keys()]
          .sort()
          .filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
          .slice(0, limit);
        pageSizes.push(keys.length);
        return new Map(keys.map((key) => [key, storage.rows.get(key)]));
      },
    };
    return { rows: storage.rows, pageSizes, paged };
  }

  it('cleans up one page per alarm, a minute apart, until every expired entry is gone', async () => {
    const { rows, pageSizes, paged } = pagedStorage();
    const alarms: number[] = [];
    let alarmAt: number | null = null;
    const start = Date.now();
    jest.useFakeTimers({ now: start });
    try {
      const adapter = new DurableObjectStorageAdapter({
        ...paged,
        getAlarm: async () => alarmAt,
        setAlarm: async (time: number) => void (alarmAt = time),
      });
      for (let entry = 0; entry < 250; entry++)
        await adapter.set(`code:${entry}`, 'row', { ttlSeconds: 1 + (entry % 5) });
      await adapter.set('kept', 'forever');

      while (alarmAt !== null && alarms.length < 10) {
        jest.setSystemTime(alarmAt);
        alarms.push(alarmAt);
        alarmAt = null;
        await adapter.sweepExpired();
      }

      expect([...rows.keys()]).toEqual(['kept']);
      expect(alarms[0]).toBe(start + 60_000);
      for (let index = 1; index < alarms.length; index++) {
        expect(alarms[index] - alarms[index - 1]).toBeGreaterThanOrEqual(60_000);
      }
      expect(Math.max(...pageSizes)).toBe(100);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lists the keys of a pattern page by page, reading only those with its prefix', async () => {
    const { pageSizes, paged } = pagedStorage();
    const adapter = new DurableObjectStorageAdapter(paged);
    for (let entry = 0; entry < 230; entry++) await adapter.set(`token:ada:${entry}`, 'row');
    for (let entry = 0; entry < 230; entry++) await adapter.set(`token:bob:${entry}`, 'row');

    expect(await adapter.keys('token:ada:*')).toHaveLength(230);
    expect(pageSizes).toEqual([100, 100, 30]);
    expect(await adapter.count()).toBe(460);
  });
});

describe('AuthStoreDurableObject alarm under parallel writes', () => {
  it('keeps the earliest expiry when writes with different TTLs run at once', async () => {
    const storage = fakeStorage();
    let alarmAt: number | null = null;
    let reads = 0;
    const alarmed = Object.assign(storage, {
      // The first read answers last, so parallel writes would interleave as a Durable Object's storage calls can.
      getAlarm: () => {
        const snapshot = alarmAt;
        const delay = reads++ === 0 ? 10 : 1;
        return new Promise<number | null>((resolve) => setTimeout(() => resolve(snapshot), delay));
      },
      setAlarm: async (time: number) => void (alarmAt = time),
    });
    const adapter = new DurableObjectStorageAdapter(alarmed);
    const start = Date.now();

    await adapter.mset([
      { key: 'refresh:1', value: 'token', options: { ttlSeconds: 3600 } },
      { key: 'pending:1', value: 'sign-in', options: { ttlSeconds: 60 } },
    ]);

    expect(alarmAt).toBeGreaterThanOrEqual(start + 60_000);
    expect(alarmAt).toBeLessThan(start + 61_000);
  });
});

describe('DurableObjectStorageClient', () => {
  it('runs every call in the auth store Durable Object, so two isolates read the same rows', async () => {
    const durableObject = new AuthStoreDurableObject({ storage: fakeStorage() });
    const env = { FRONTMCP_AUTH_STORE: bindingTo(durableObject) };
    const firstIsolate = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => env);
    const secondIsolate = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => env);

    await firstIsolate.set('refresh:1', 'token', { ttlSeconds: 300 });

    expect(await secondIsolate.get('refresh:1')).toBe('token');
    expect(await secondIsolate.keys()).toEqual(['refresh:1']);
    expect(await secondIsolate.mget(['refresh:1', 'missing'])).toEqual(['token', null]);
    expect(env.FRONTMCP_AUTH_STORE.idFromName).toHaveBeenCalledWith('frontmcp-auth-store');
  });

  it('carries a sign-in across isolates: pending on one, its code redeemed once on another', async () => {
    const durableObject = new AuthStoreDurableObject({ storage: fakeStorage() });
    const env = { FRONTMCP_AUTH_STORE: bindingTo(durableObject) };
    const isolate = () =>
      new StorageAuthorizationStore(new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => env));
    const authorizeIsolate = isolate();
    const callbackIsolate = isolate();
    const tokenIsolate = isolate();
    const request = {
      clientId: 'desk-client',
      redirectUri: 'https://desk.example.com/callback',
      scopes: ['read'],
      pkce: { challenge: 'challenge', method: 'S256' as const },
    };

    const pending = authorizeIsolate.createPendingRecord(request);
    await authorizeIsolate.storePendingAuthorization(pending);
    expect(await callbackIsolate.getPendingAuthorization(pending.id)).toMatchObject({ clientId: 'desk-client' });

    const code = callbackIsolate.createCodeRecord({ ...request, userSub: 'user-1' });
    await callbackIsolate.storeAuthorizationCode(code);
    await callbackIsolate.deletePendingAuthorization(pending.id);

    expect(await tokenIsolate.getAuthorizationCode(code.code)).toMatchObject({ userSub: 'user-1' });
    await tokenIsolate.markCodeUsed(code.code);
    await expect(authorizeIsolate.markCodeUsed(code.code)).rejects.toThrow();
  });

  it('answers every StorageAdapter call as the Durable Object side does', async () => {
    const durableObject = new AuthStoreDurableObject({ storage: fakeStorage() });
    const client = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => ({
      FRONTMCP_AUTH_STORE: bindingTo(durableObject),
    }));
    await client.connect();

    await client.mset([
      { key: 'a', value: '1' },
      { key: 'b', value: '2', options: { ttlSeconds: 60 } },
    ]);
    expect(await client.exists('a')).toBe(true);
    expect(await client.count('*')).toBe(2);
    expect(await client.ttl('b')).toBe(60);
    expect(await client.expire('a', 30)).toBe(true);
    expect(await client.extendTtl('a', 90)).toBe(true);
    expect(await client.ttl('a')).toBe(90);
    expect(await client.incrBy('n', 5)).toBe(5);
    expect(await client.decr('n')).toBe(4);
    expect(await client.setIfEquals('a', '1', 'one')).toBe(true);
    expect(await client.expireIfEquals('a', 'stale', 10)).toBe(false);
    expect(await client.deleteIfEquals('a', 'one')).toBe(true);
    expect(await client.delete('b')).toBe(true);
    expect(await client.delete('b')).toBe(false);
    expect(await client.mdelete(['n', 'missing'])).toBe(1);
    expect(await client.keys('*')).toEqual([]);
    await client.disconnect();
  });

  it('offers no pub/sub, as a Durable Object store has none', async () => {
    const client = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => ({}));

    expect(client.supportsPubSub()).toBe(false);
    await expect(client.publish('channel', 'message')).rejects.toThrow('publish is not supported by durable-object');
    await expect(client.subscribe('channel', () => undefined)).rejects.toThrow(
      'subscribe is not supported by durable-object',
    );
  });

  it('reports a call the Durable Object refused with its operation and error', async () => {
    const durableObject = new AuthStoreDurableObject({ storage: fakeStorage() });
    const client = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => ({
      FRONTMCP_AUTH_STORE: bindingTo(durableObject),
    }));
    await client.set('text', 'abc');

    await expect(client.incr('text')).rejects.toThrow(AuthStoreCallError);
    await expect(client.incr('text')).rejects.toThrow(/Auth store incr failed .*not an integer/);
  });

  it('says how to bind the Durable Object when the binding is missing', async () => {
    const client = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => ({}));

    expect(await client.ping()).toBe(false);
    await expect(client.get('key')).rejects.toThrow(/binding "FRONTMCP_AUTH_STORE" is not bound/);
  });

  it('refuses a body that is not JSON', async () => {
    const durableObject = new AuthStoreDurableObject({ storage: fakeStorage() });

    const response = await durableObject.fetch(
      new Request('https://frontmcp-auth-store.internal/', { method: 'POST', body: 'not json' }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { name: 'TypeError', message: 'The auth store call is not JSON.' },
    });
  });

  it('needs the Durable Object state storage', () => {
    expect(() => new AuthStoreDurableObject({})).toThrow('the Durable Object state has no storage');
  });

  it('refuses a call that is not a storage operation', async () => {
    const durableObject = new AuthStoreDurableObject({ storage: fakeStorage() });

    const response = await durableObject.fetch(
      new Request('https://frontmcp-auth-store.internal/', {
        method: 'POST',
        body: JSON.stringify({ op: 'disconnect', args: [] }),
      }),
    );

    expect(response.status).toBe(400);
  });
});

describe('withAuthTokenStorage', () => {
  const adapter = new DurableObjectStorageClient('FRONTMCP_AUTH_STORE', () => ({}));
  const base = { info: { name: 'desk', version: '1.0.0' }, apps: [] };

  it.each(['local', 'remote'])('keeps %s auth state in the auth store', (mode) => {
    const config = withAuthTokenStorage({ ...base, auth: { mode } } as never, adapter);
    expect((config as { auth: { tokenStorage: unknown } }).auth.tokenStorage).toEqual({ adapter });
  });

  it('replaces the memory default', () => {
    const config = withAuthTokenStorage({ ...base, auth: { mode: 'local', tokenStorage: 'memory' } } as never, adapter);
    expect((config as { auth: { tokenStorage: unknown } }).auth.tokenStorage).toEqual({ adapter });
  });

  it('leaves a server without server-kept auth state as it is', () => {
    const config = { ...base, auth: { mode: 'transparent' } } as never;
    expect(withAuthTokenStorage(config, adapter)).toBe(config);
    expect(withAuthTokenStorage(base as never, adapter)).toBe(base);
  });

  it('keeps a token storage the server names itself, and says so', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = { ...base, auth: { mode: 'local', tokenStorage: { redis: { provider: 'vercel-kv' } } } } as never;

    expect(withAuthTokenStorage(config, adapter)).toBe(config);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('auth store Durable Object'));
    warn.mockRestore();
  });
});
