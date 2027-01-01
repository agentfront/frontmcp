/**
 * Each signed request to a webhook workflow, a webhook channel or the publish endpoint is claimed once: in the store
 * the server's instances share, by one write that succeeds for one caller, for as long as its timestamp is accepted;
 * and in this process's memory without such a store.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createNamespacedStorage,
  createStorage,
  MemoryStorageAdapter,
  mkdtemp,
  resetRuntimeContext,
  rm,
  setWorkerBindings,
  StorageNotSupportedError,
  type StorageAdapter,
  type StorageConfig,
} from '@frontmcp/utils';

import { createTestD1Database, createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { type FrontMcpConfigType, type ScopeEntry } from '../../common';
import { serverKeyPart } from '../../common/utils/server-keys.utils';
import { ScopeConfigurationError } from '../../errors';
import { markManifestMode } from '../../front-mcp/manifest-mode.flag';
import { CLAIM_TIMEOUT_MS, type ClaimStorage } from '../../storage/shared-claims';
import { signWorkflowWebhook } from '../../workflow/trigger/workflow-webhook.signature';
import { SignedRequestClaims, signedRequestClaimsOf, type SignedRequestEndpoint } from '../signed-request.claims';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, createStorage: jest.fn(actual.createStorage) };
});

const openedStorage = createStorage as jest.MockedFunction<typeof createStorage>;
const actualUtils = jest.requireActual<typeof import('@frontmcp/utils')>('@frontmcp/utils');

const NOW = 1_700_000_000;
const OWNER = { serverName: 'releases', scopeId: 'root' };
const DEPLOY: SignedRequestEndpoint = { kind: 'workflow', name: 'deploy' };
const RELEASE: SignedRequestEndpoint = { kind: 'workflow', name: 'release' };
const signedAt = (timestamp: number, digit = 'a') => ({ signature: digit.repeat(64), timestamp });

const loggerOf = () => ({ warn: jest.fn(), error: jest.fn() });

/** One instance of the server whose claims are in `store`. */
const instanceOn = (store: ClaimStorage, owner = OWNER, settle = jest.fn()) =>
  new SignedRequestClaims(owner, loggerOf(), { open: async () => store, settle });

async function memoryStore(): Promise<MemoryStorageAdapter> {
  const store = new MemoryStorageAdapter();
  await store.connect();
  return store;
}

afterEach(() => {
  jest.restoreAllMocks();
  openedStorage.mockReset();
  openedStorage.mockImplementation(actualUtils.createStorage);
});

describe('claims in the store of every instance', () => {
  it('gives a request to the first instance that claims it, and to no other after that', async () => {
    const store = await memoryStore();

    expect(await instanceOn(store).claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await instanceOn(store).claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
  });

  it('gives a request that two instances in one process claim in one SQLite file at the same moment to one of them', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'webhook-claims-'));
    const config: StorageConfig = { type: 'sqlite', sqlite: { path: join(directory, 'state.sqlite') } };
    const stores = [await createStorage(config), await createStorage(config)];
    try {
      const instances = stores.map((store) => instanceOn(store));
      for (const digit of ['a', 'b', 'c', 'd', 'e']) {
        const answers = await Promise.all(
          [...instances, ...instances].map((claims) => claims.claim(DEPLOY, signedAt(NOW, digit), NOW)),
        );

        expect(answers.filter((answer) => answer === undefined)).toHaveLength(1);
        expect(answers.filter((answer) => answer === 'replayed')).toHaveLength(3);
      }
    } finally {
      for (const store of stores) await store.disconnect();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['signed now', 0, 361],
    ['signed as far ahead as is accepted', 300, 661],
    ['signed as long ago as is accepted', -300, 61],
  ])('keeps the claim of a request %s while any clock a minute off accepts it', async (_label, offset, ttlSeconds) => {
    const store = await memoryStore();
    const setIfAbsent = jest.spyOn(store, 'setIfAbsent');

    await instanceOn(store).claim(DEPLOY, signedAt(NOW + offset), NOW);

    expect(setIfAbsent).toHaveBeenCalledWith(expect.any(String), expect.any(String), { ttlSeconds });
  });

  it('still refuses a request signed ahead of time in the last second its timestamp is accepted', async () => {
    let nowMs = NOW * 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const store = await memoryStore();
    expect(await instanceOn(store).claim(DEPLOY, signedAt(NOW + 300), NOW)).toBeUndefined();

    nowMs = (NOW + 600) * 1000 + 999;

    expect(await instanceOn(store).claim(DEPLOY, signedAt(NOW + 300), NOW + 600)).toBe('replayed');
  });

  it('claims for one endpoint, by its kind and name, of one scope of one server', async () => {
    const store = await memoryStore();
    const others = [
      await instanceOn(store).claim(DEPLOY, signedAt(NOW), NOW),
      await instanceOn(store).claim(RELEASE, signedAt(NOW), NOW),
      await instanceOn(store).claim({ kind: 'channel', name: 'deploy' }, signedAt(NOW), NOW),
      await instanceOn(store).claim({ kind: 'channel', name: 'release' }, signedAt(NOW), NOW),
      await instanceOn(store).claim({ kind: 'events', name: 'deploy' }, signedAt(NOW), NOW),
      await instanceOn(store, { ...OWNER, scopeId: 'billing' }).claim(DEPLOY, signedAt(NOW), NOW),
      await instanceOn(store, { ...OWNER, serverName: 'other' }).claim(DEPLOY, signedAt(NOW), NOW),
    ];

    expect(others).toEqual(others.map(() => undefined));
    expect(await store.keys('*')).toHaveLength(others.length);
  });

  it('writes a key of one length that holds neither the signature nor a name', async () => {
    const store = await memoryStore();
    const signed = signedAt(NOW);

    await instanceOn(store).claim(DEPLOY, signed, NOW);
    await instanceOn(store).claim({ kind: 'workflow', name: 'w'.repeat(5_000) }, signed, NOW);

    const keys = await store.keys('*');
    expect(keys).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(keys).not.toContain(signed.signature);
    expect(await store.mget(keys)).not.toContainEqual(expect.stringContaining(signed.signature));
  });

  it('holds a claim whose answer was lost and that the client sent again', async () => {
    const store = await memoryStore();
    const resending = {
      get: (key: string) => store.get(key),
      set: (key: string, value: string) => store.set(key, value),
      setIfAbsent: async (key: string, value: string, options?: { ttlSeconds?: number }) => {
        await store.setIfAbsent(key, value, options);
        return store.setIfAbsent(key, value, options);
      },
    };

    expect(await instanceOn(resending).claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await instanceOn(resending).claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
  });
});

describe('a store that does not claim', () => {
  it('is unavailable for the request it failed, never replaced by memory, and asked again for the next', async () => {
    const store = await memoryStore();
    jest.spyOn(store, 'setIfAbsent').mockRejectedValueOnce(new Error('connection lost'));
    const logger = loggerOf();
    const claims = new SignedRequestClaims(OWNER, logger, { open: async () => store, settle: jest.fn() });

    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('unavailable');
    expect(logger.error).toHaveBeenCalledWith('The store did not claim a signed request: connection lost');
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await store.keys('*')).toHaveLength(1);
  });

  it('is unavailable for the request it failed without saying why', async () => {
    const store = await memoryStore();
    jest.spyOn(store, 'setIfAbsent').mockRejectedValue(undefined);

    expect(await instanceOn(store).claim(DEPLOY, signedAt(NOW), NOW)).toBe('unavailable');
  });

  it('is opened again after it could not be opened, and once when it could', async () => {
    const store = await memoryStore();
    const open = jest.fn(async () => store).mockRejectedValueOnce(new Error('no route to the store'));
    const claims = new SignedRequestClaims(OWNER, loggerOf(), { open, settle: jest.fn() });

    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('unavailable');
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('is unavailable once it has not answered within the time a request waits', async () => {
    jest.useFakeTimers();
    try {
      const silent = {
        get: async () => null,
        set: async () => undefined,
        setIfAbsent: () => new Promise<boolean>(() => undefined),
      };
      const answer = instanceOn(silent).claim(DEPLOY, signedAt(NOW), NOW);

      await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);

      expect(await answer).toBe('unavailable');
    } finally {
      jest.useRealTimers();
    }
  });

  it('is opened anew after an open that never ends, whichever of the waiting requests gives up on it', async () => {
    jest.useFakeTimers();
    try {
      const store = await memoryStore();
      const open = jest.fn(async () => store).mockReturnValueOnce(new Promise(() => undefined));
      const claims = new SignedRequestClaims(OWNER, loggerOf(), { open, settle: jest.fn() });

      const first = claims.claim(DEPLOY, signedAt(NOW, 'a'), NOW);
      await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS / 2);
      const second = claims.claim(DEPLOY, signedAt(NOW, 'b'), NOW);
      await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS / 2);
      expect(await first).toBe('unavailable');
      expect(await claims.claim(DEPLOY, signedAt(NOW, 'c'), NOW)).toBeUndefined();
      await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS / 2);
      expect(await second).toBe('unavailable');

      expect(await claims.claim(DEPLOY, signedAt(NOW, 'c'), NOW)).toBe('replayed');
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays open when only a claim took too long', async () => {
    jest.useFakeTimers();
    try {
      const store = await memoryStore();
      jest.spyOn(store, 'setIfAbsent').mockReturnValueOnce(new Promise(() => undefined));
      const open = jest.fn(async () => store);
      const claims = new SignedRequestClaims(OWNER, loggerOf(), { open, settle: jest.fn() });

      const answer = claims.claim(DEPLOY, signedAt(NOW, 'a'), NOW);
      await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);

      expect(await answer).toBe('unavailable');
      expect(await claims.claim(DEPLOY, signedAt(NOW, 'b'), NOW)).toBeUndefined();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is claimed in with its conditional set when that is the write it has for one caller only', async () => {
    const store = await memoryStore();
    const withoutSetIfAbsent: ClaimStorage = {
      get: (key) => store.get(key),
      set: (key, value, options) => store.set(key, value, options),
      setIfAbsent: async () => Promise.reject(new StorageNotSupportedError('setIfAbsent', 'this storage')),
    };
    const claimAtOnce = Array.from({ length: 5 }, () =>
      instanceOn(withoutSetIfAbsent).claim(DEPLOY, signedAt(NOW), NOW),
    );

    const refusals = await Promise.all(claimAtOnce);

    expect(refusals.filter((refusal) => refusal === undefined)).toHaveLength(1);
    expect(refusals.filter((refusal) => refusal === 'replayed')).toHaveLength(4);
  });

  const withoutOneCallerWrite = () => ({
    get: async () => null,
    set: jest.fn().mockRejectedValue(new StorageNotSupportedError('ifNotExists', 'this storage')),
    setIfAbsent: jest.fn().mockRejectedValue(new StorageNotSupportedError('setIfAbsent', 'this storage')),
  });

  it('gives way to memory when it has no write that succeeds for one caller only, and says so once', async () => {
    const store = withoutOneCallerWrite();
    const settle = jest.fn();
    const claims = instanceOn(store, OWNER, settle);

    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
    expect(await claims.claim(RELEASE, signedAt(NOW), NOW)).toBeUndefined();
    expect(store.setIfAbsent).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(expect.stringContaining("the store can't claim a request"));
  });

  it('takes no request when it has no such write and memory is not accepted in its place', async () => {
    const settle = jest.fn(() => {
      throw new Error('not accepted');
    });
    const claims = instanceOn(withoutOneCallerWrite(), OWNER, settle);

    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('unavailable');
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('unavailable');
  });
});

describe('claims in memory', () => {
  it('gives a request once, and refuses requests beyond the ones it can remember', async () => {
    const claims = new SignedRequestClaims(OWNER, loggerOf());
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');

    for (let index = 1; index < 10_000; index++) {
      await claims.claim(DEPLOY, { signature: String(index), timestamp: NOW }, NOW);
    }

    expect(await claims.claim(DEPLOY, signedAt(NOW, 'b'), NOW)).toBe('too many');
    expect(await claims.claim(RELEASE, signedAt(NOW, 'b'), NOW)).toBeUndefined();
    expect(await claims.claim({ kind: 'channel', name: 'deploy' }, signedAt(NOW, 'b'), NOW)).toBeUndefined();
  });
});

describe('taking a request', () => {
  const SECRET = 'test-signed-request-secret-0123456789';
  const body = new TextEncoder().encode('{"ref":"main"}');

  function signedRequest(timestamp = String(Math.floor(Date.now() / 1000)), secret = SECRET) {
    const signature = signWorkflowWebhook(secret, timestamp, body);
    return { headers: { 'x-frontmcp-timestamp': timestamp, 'x-frontmcp-signature': signature }, body };
  }

  it('takes a signed request once, however its hex is written', async () => {
    const store = await memoryStore();
    const request = signedRequest();
    const hex = request.headers['x-frontmcp-signature'].slice(3);
    const upperCase = {
      ...request,
      headers: { ...request.headers, 'x-frontmcp-signature': `v1=${hex.toUpperCase()}` },
    };

    expect(await instanceOn(store).take(DEPLOY, request, SECRET)).toBeUndefined();
    expect(await instanceOn(store).take(DEPLOY, upperCase, SECRET)).toBe('replayed');
  });

  it('claims nothing for a request whose signature or timestamp is wrong, and says which', async () => {
    const store = await memoryStore();
    const old = String(Math.floor(Date.now() / 1000) - 301);

    expect(await instanceOn(store).take(DEPLOY, signedRequest(undefined, `other-${SECRET}`), SECRET)).toBe(
      'bad signature',
    );
    expect(await instanceOn(store).take(DEPLOY, signedRequest(old), SECRET)).toBe('expired');
    expect(await store.keys('*')).toEqual([]);
  });
});

describe('signedRequestClaimsOf', () => {
  const redis = { provider: 'redis', host: 'redis.internal', port: 6380 };
  const jobsRedis = { provider: 'redis', host: 'jobs.internal' };
  const upstash = { provider: 'upstash', url: 'https://claims.upstash.test', token: 'test-token' };
  const sqlite = { path: '/data/state.sqlite' };
  const jobsSqlite = { path: '/data/jobs.sqlite' };
  const eventsRedis = { provider: 'redis', host: 'events.internal' };
  const eventsSqlite = { path: '/data/events.sqlite' };

  interface StoreOptions {
    redis?: unknown;
    jobs?: unknown;
    events?: unknown;
    idempotency?: unknown;
  }

  function scopeOf(
    metadata: StoreOptions,
    stores: { sqlite?: { path: string }; tokenStorageAdapter?: StorageAdapter; tokenStorage?: unknown } = {},
    { serverName, scopeId } = OWNER,
  ): { scope: ScopeEntry; logger: ReturnType<typeof loggerOf>; dispose: () => Promise<void> } {
    const logger = loggerOf();
    const callbacks: Array<() => unknown> = [];
    const scope = {
      id: scopeId,
      logger,
      metadata: { info: { name: serverName, version: '1.0.0' }, ...metadata },
      topLevelSqlite: stores.sqlite,
      auth: {
        options: { mode: 'local', tokenStorage: stores.tokenStorage },
        tokenStorageAdapter: stores.tokenStorageAdapter,
      },
      onDispose: (callback: () => unknown) => callbacks.push(callback),
    } as unknown as ScopeEntry;
    return {
      scope,
      logger,
      dispose: async () => {
        for (const callback of callbacks) await callback();
      },
    };
  }

  /** What the claims of a scope opened for their first request. */
  async function openedFor(
    metadata: StoreOptions,
    stores: { sqlite?: { path: string } } = {},
  ): Promise<StorageConfig | undefined> {
    openedStorage.mockImplementation(async () => createNamespacedStorage(await memoryStore(), '') as never);
    const claims = signedRequestClaimsOf(scopeOf(metadata, stores).scope);
    expect(openedStorage).not.toHaveBeenCalled();
    expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    return openedStorage.mock.calls[0]?.[0];
  }

  it.each([
    [
      'the Redis of jobs.store first',
      { redis, jobs: { enabled: true, store: { redis: jobsRedis } } },
      { type: 'redis', host: 'jobs.internal', prefix: 'mcp:jobs:webhook:' },
    ],
    [
      'the top-level redis before the SQLite of jobs.store',
      { redis: { ...redis, keyPrefix: 'shop:' }, jobs: { enabled: true, store: { sqlite: jobsSqlite } } },
      { type: 'redis', host: 'redis.internal', prefix: 'shop:jobs:webhook:' },
    ],
    [
      'the top-level redis when the runs are kept in memory',
      { redis, jobs: { enabled: true, store: false } },
      { type: 'redis', host: 'redis.internal' },
    ],
    ['Upstash', { redis: upstash }, { type: 'upstash' }],
    [
      'the SQLite of jobs.store before the top-level sqlite',
      { jobs: { enabled: true, store: { sqlite: jobsSqlite, keyPrefix: 'runs:' } } },
      { type: 'sqlite', path: jobsSqlite.path, prefix: 'runs:webhook:' },
    ],
    [
      'the top-level redis before the Redis of events.store',
      { redis, events: { store: { redis: eventsRedis, keyPrefix: 'shop:events:' } } },
      { type: 'redis', host: 'redis.internal', prefix: 'mcp:jobs:webhook:' },
    ],
    [
      'the top-level redis before the SQLite of events.store',
      { redis, events: { store: { sqlite: eventsSqlite } } },
      { type: 'redis', host: 'redis.internal', prefix: 'mcp:jobs:webhook:' },
    ],
    [
      'the Redis of events.store, under its key prefix, before the SQLite of jobs.store',
      {
        jobs: { enabled: true, store: { sqlite: jobsSqlite, keyPrefix: 'runs:' } },
        events: { store: { redis: eventsRedis, keyPrefix: 'shop:events:' } },
      },
      { type: 'redis', host: 'events.internal', prefix: 'shop:events:webhook:' },
    ],
    [
      'the Redis of events.store before the top-level sqlite',
      { events: { store: { redis: eventsRedis } } },
      { type: 'redis', host: 'events.internal', prefix: 'mcp:events:webhook:' },
    ],
    [
      'the top-level sqlite before the SQLite of events.store',
      { events: { store: { sqlite: eventsSqlite } } },
      { type: 'sqlite', path: sqlite.path, prefix: 'mcp:jobs:webhook:' },
    ],
    ['the top-level sqlite', {}, { type: 'sqlite', path: sqlite.path, prefix: 'mcp:jobs:webhook:' }],
  ])('uses %s, opened with the first request, and never a memory fallback', async (_label, metadata, expected) => {
    const opened = await openedFor(metadata, { sqlite });

    const { type, prefix, host, path } = expected as Record<string, string | undefined>;
    expect(opened).toEqual(expect.objectContaining({ type, fallback: 'error', ...(prefix ? { prefix } : {}) }));
    if (host) expect(JSON.stringify(opened)).toContain(host);
    if (path) expect(opened?.sqlite?.path).toBe(path);
  });

  it('uses the SQLite of events.store when the server has no store of its own', async () => {
    const opened = await openedFor({ events: { store: { sqlite: eventsSqlite, keyPrefix: 'shop:events:' } } });

    expect(opened).toEqual(
      expect.objectContaining({ type: 'sqlite', fallback: 'error', prefix: 'shop:events:webhook:' }),
    );
    expect(opened?.sqlite?.path).toBe(eventsSqlite.path);
  });

  describe('with a store of a Cloudflare Worker', () => {
    const d1 = { type: 'cloudflare-d1' };
    const durableObject = { type: 'cloudflare-durable-object' };

    beforeEach(() => setWorkerBindings(createTestWorkerBindings()));

    afterEach(() => setWorkerBindings({}));

    it.each([
      [
        'jobs.store before events.store and idempotency.store',
        { jobs: { store: d1 }, events: { store: durableObject }, idempotency: { store: durableObject } },
        { type: 'cloudflare-d1', prefix: 'mcp:jobs:webhook:' },
      ],
      [
        'events.store before idempotency.store',
        { events: { store: { ...durableObject, keyPrefix: 'shop:' } }, idempotency: { store: d1 } },
        { type: 'cloudflare-durable-object', prefix: 'shop:webhook:' },
      ],
      [
        'idempotency.store, under the name of the server,',
        { idempotency: { store: d1 } },
        { type: 'cloudflare-d1', prefix: `mcp:idempotency:${serverKeyPart(OWNER.serverName)}:webhook:` },
      ],
      [
        'the key prefix of idempotency.store',
        { idempotency: { store: { ...durableObject, keyPrefix: 'desk:' } } },
        { type: 'cloudflare-durable-object', prefix: 'desk:webhook:' },
      ],
      [
        'the binding the option names',
        { idempotency: { store: { ...d1, cloudflareD1: { database: createTestD1Database(), table: 'claims' } } } },
        { type: 'cloudflare-d1', cloudflareD1: expect.objectContaining({ table: 'claims' }) },
      ],
      ['the top-level redis first', { redis, idempotency: { store: d1 } }, { type: 'redis' }],
    ])('uses %s', async (_label, metadata, expected) => {
      expect(await openedFor(metadata)).toEqual(expect.objectContaining({ ...expected, fallback: 'error' }));
    });

    it('uses it before a token storage that is no Redis, which may have no write for one caller only', async () => {
      openedStorage.mockImplementation(async () => createNamespacedStorage(await memoryStore(), '') as never);
      const tokens = await memoryStore();
      const tokenStorageAdapter = createNamespacedStorage(tokens, 'tokens') as unknown as StorageAdapter;
      const { scope } = scopeOf({ idempotency: { store: d1 } }, { tokenStorageAdapter, tokenStorage: { adapter: {} } });

      expect(await signedRequestClaimsOf(scope).claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();

      expect(openedStorage).toHaveBeenCalledWith(expect.objectContaining({ type: 'cloudflare-d1' }));
      expect(await tokens.keys('*')).toEqual([]);
    });

    it.each([
      ['jobs.store', { jobs: { enabled: false, store: d1 } }, 'FRONTMCP_DB'],
      ['events.store', { events: { store: durableObject } }, 'FRONTMCP_STORE'],
      ['idempotency.store', { idempotency: { store: d1 } }, 'FRONTMCP_DB'],
    ])('stops the start when the Worker lacks the binding of %s, and names both', (option, metadata, binding) => {
      setWorkerBindings({});

      expect(() => signedRequestClaimsOf(scopeOf(metadata).scope)).toThrow(
        new RegExp(`^${option}\\.type is '.+', but the Worker has no binding "${binding}"`),
      );
    });
  });

  it.each([
    ['Redis', { store: { redis: jobsRedis } }, { type: 'redis' }],
    ['SQLite', { store: { sqlite } }, { type: 'sqlite' }],
  ])('uses the %s of idempotency.store when the server has no other store', async (_label, idempotency, expected) => {
    const prefix = `mcp:idempotency:${serverKeyPart(OWNER.serverName)}:webhook:`;

    expect(await openedFor({ idempotency })).toEqual(
      expect.objectContaining({ ...expected, prefix, fallback: 'error' }),
    );
  });

  it('claims for its own scope of its own server in a store that others use too', async () => {
    const shared = await memoryStore();
    openedStorage.mockImplementation(async () => createNamespacedStorage(shared, '') as never);
    const claimsOf = (owner: typeof OWNER) => signedRequestClaimsOf(scopeOf({}, { sqlite }, owner).scope);

    expect(await claimsOf(OWNER).claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await claimsOf({ ...OWNER, scopeId: 'billing' }).claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await claimsOf({ ...OWNER, serverName: 'other' }).claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await claimsOf(OWNER).claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
  });

  it('gives every endpoint of a scope the same claims, on one open store', async () => {
    openedStorage.mockImplementation(async () => createNamespacedStorage(await memoryStore(), '') as never);
    const { scope } = scopeOf({}, { sqlite });

    expect(await signedRequestClaimsOf(scope).claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await signedRequestClaimsOf(scope).claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
    expect(signedRequestClaimsOf(scopeOf({}, { sqlite }).scope)).not.toBe(signedRequestClaimsOf(scope));
    expect(openedStorage).toHaveBeenCalledTimes(1);
  });

  it('closes the store it opened with the scope', async () => {
    const storage = await actualUtils.createStorage({ type: 'memory' });
    const disconnect = jest.spyOn(storage, 'disconnect');
    openedStorage.mockResolvedValue(storage);
    const { scope, dispose } = scopeOf({}, { sqlite });
    await signedRequestClaimsOf(scope).claim(DEPLOY, signedAt(NOW), NOW);
    expect(disconnect).not.toHaveBeenCalled();

    await dispose();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('closes a store that opened after the claims gave up on it, and not with the scope again', async () => {
    jest.useFakeTimers();
    try {
      const late = await actualUtils.createStorage({ type: 'memory' });
      const disconnect = jest.spyOn(late, 'disconnect');
      let finishOpening: (storage: typeof late) => void = () => undefined;
      openedStorage.mockReturnValueOnce(new Promise((resolve) => (finishOpening = resolve)));
      const { scope, dispose } = scopeOf({}, { sqlite });
      const answer = signedRequestClaimsOf(scope).claim(DEPLOY, signedAt(NOW), NOW);
      await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
      expect(await answer).toBe('unavailable');
      expect(disconnect).not.toHaveBeenCalled();

      finishOpening(late);
      await jest.advanceTimersByTimeAsync(0);
      expect(disconnect).toHaveBeenCalledTimes(1);

      await dispose();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('with a store in auth.tokenStorage', () => {
    /** The store a token storage keeps its keys in, and that token storage: no MemoryStorageAdapter, as Redis is none. */
    async function tokenStore(): Promise<{ shared: MemoryStorageAdapter; tokens: StorageAdapter }> {
      const shared = await memoryStore();
      return { shared, tokens: createNamespacedStorage(shared, 'tokens') as unknown as StorageAdapter };
    }

    beforeEach(() => {
      openedStorage.mockImplementation(async () => createNamespacedStorage(await memoryStore(), '') as never);
    });

    it.each<[string, StoreOptions, { sqlite?: { path: string } }]>([
      ['jobs.store and the top-level sqlite', { jobs: { enabled: true, store: { sqlite: jobsSqlite } } }, { sqlite }],
      ['events.store', { events: { store: { sqlite: eventsSqlite, keyPrefix: 'shop:events:' } } }, {}],
    ])(
      'uses it when it is a Redis, before the SQLite file of %s, which one machine has',
      async (_label, metadata, files) => {
        const { shared, tokens } = await tokenStore();
        const tokenStorage = { redis: { host: 'tokens.internal' } };
        const claimsOf = () =>
          signedRequestClaimsOf(scopeOf(metadata, { ...files, tokenStorageAdapter: tokens, tokenStorage }).scope);

        expect(await claimsOf().claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
        expect(await claimsOf().claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
        expect(openedStorage).not.toHaveBeenCalled();
        expect(await shared.keys('*')).toEqual([expect.stringMatching(/^tokens:mcp:jobs:webhook:[0-9a-f]{64}$/)]);
      },
    );

    it.each([
      ['a Redis', 'the top-level redis', { redis: { host: 'tokens.internal' } }, { redis }, 'redis'],
      [
        'a Redis',
        'the Redis of events.store',
        { redis: { host: 'tokens.internal' } },
        { events: { store: { redis: eventsRedis } } },
        'redis',
      ],
      ['a SQLite file', 'the top-level sqlite', { sqlite: { path: '/data/tokens.sqlite' } }, {}, 'sqlite'],
      [
        'a store of its own, which may have no write for one caller only,',
        'the top-level sqlite',
        { adapter: {} },
        {},
        'sqlite',
      ],
    ])('uses %s after %s', async (_label, _first, tokenStorage, metadata, type) => {
      const { shared, tokens } = await tokenStore();
      const { scope } = scopeOf(metadata, { sqlite, tokenStorageAdapter: tokens, tokenStorage });
      const claims = signedRequestClaimsOf(scope);

      expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();

      expect(openedStorage).toHaveBeenCalledWith(expect.objectContaining({ type }));
      expect(await shared.keys('*')).toEqual([]);
    });
  });

  it('shares the store of auth.tokenStorage when the server has no other', async () => {
    const shared = await memoryStore();
    // Not a MemoryStorageAdapter itself, as the store of a database is not
    const tokenStorageAdapter = createNamespacedStorage(shared, 'tokens') as unknown as StorageAdapter;
    const claimsOf = () => signedRequestClaimsOf(scopeOf({}, { tokenStorageAdapter }).scope);

    expect(await claimsOf().claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
    expect(await claimsOf().claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
    expect(await shared.keys('*')).toEqual([expect.stringMatching(/^tokens:mcp:jobs:webhook:[0-9a-f]{64}$/)]);
  });

  describe('without a store its instances share', () => {
    afterEach(() => {
      delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
      resetRuntimeContext();
    });

    it('claims in memory, and says so at startup where instances come and go', async () => {
      process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'serverless';
      resetRuntimeContext();
      const { scope, logger } = scopeOf({}, { tokenStorageAdapter: await memoryStore() });

      const claims = signedRequestClaimsOf(scope);

      expect(signedRequestClaimsOf(scope)).toBe(claims);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the server has no store its instances share'));
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
      expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
      expect(openedStorage).not.toHaveBeenCalled();
    });

    it('stops the start of a distributed server, and names the store and the option it can set', () => {
      process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
      resetRuntimeContext();

      const start = () => signedRequestClaimsOf(scopeOf({}).scope);

      expect(start).toThrow(ScopeConfigurationError);
      expect(start).toThrow('the server has no store its instances share');
      expect(start).toThrow('idempotency: { allowPerInstanceReplay: true }');
    });

    it('claims in memory in a distributed server that accepts it, and in one a build only reads', async () => {
      process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
      resetRuntimeContext();
      const accepted = scopeOf({ idempotency: { allowPerInstanceReplay: true } });
      const read = scopeOf({});
      markManifestMode(read.scope.metadata as FrontMcpConfigType);

      for (const { scope, logger } of [accepted, read]) {
        const claims = signedRequestClaimsOf(scope);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBeUndefined();
        expect(await claims.claim(DEPLOY, signedAt(NOW), NOW)).toBe('replayed');
      }
    });

    it('says nothing in a long-lived process', () => {
      const { scope, logger } = scopeOf({});

      signedRequestClaimsOf(scope);

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
