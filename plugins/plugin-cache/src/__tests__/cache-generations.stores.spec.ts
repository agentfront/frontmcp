/**
 * The generations each store keeps so entries can be invalidated (#1628): memory, Redis and Vercel KV, with only the
 * GET and SET commands a shared store already serves.
 */
import { CacheAccessor } from '../cache.accessor';
import { generationKeysOfCall, generationKeysOfTarget } from '../cache.keys';
import CacheMemoryProvider from '../providers/cache-memory.provider';
import CacheRedisProvider from '../providers/cache-redis.provider';
import CacheVercelKvProvider from '../providers/cache-vercel-kv.provider';
import { createFakeRedis } from './fixtures/fake-redis.fixture';

const mockKvMget = jest.fn();
const mockKvSet = jest.fn();

jest.mock('@vercel/kv', () => ({
  createClient: jest.fn(() => ({
    set: mockKvSet,
    get: jest.fn(),
    mget: mockKvMget,
    del: jest.fn(),
    exists: jest.fn(),
  })),
}));

describe('store generations', () => {
  it('gives a key a new generation on the memory store each time it is renewed, until it expires', async () => {
    const store = new CacheMemoryProvider();
    await expect(store.readGenerations(['generation:tag:x'])).resolves.toEqual([null]);

    await store.renewGenerations(['generation:tag:x']);
    const [first] = await store.readGenerations(['generation:tag:x']);
    await store.renewGenerations(['generation:tag:x'], 60);
    const [second, untouched] = await store.readGenerations(['generation:tag:x', 'generation:tag:y']);

    expect(first).not.toBeNull();
    expect(second).not.toBe(first);
    expect(untouched).toBeNull();
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await expect(store.readGenerations(['generation:tag:x'])).resolves.toEqual([null]);
    now.mockRestore();
    await store.close();
  });

  it('forgets expired generations in its sweep', async () => {
    jest.useFakeTimers();
    const store = new CacheMemoryProvider({ sweepIntervalSeconds: 1 });
    await store.renewGenerations(['generation:tag:x'], 1);
    await store.renewGenerations(['generation:tag:y']);
    jest.advanceTimersByTime(2_000);
    jest.useRealTimers();

    await expect(store.readGenerations(['generation:tag:x', 'generation:tag:y'])).resolves.toEqual([
      null,
      expect.any(String),
    ]);
    await store.close();
  });

  it('reads generations with one MGET on Redis, and sets a random one with its TTL, under the keyPrefix', async () => {
    const client = createFakeRedis();
    const store = new CacheRedisProvider({ type: 'redis-client', client, keyPrefix: 'app:' });

    await store.renewGenerations(['generation:tag:x'], 360);
    await store.renewGenerations(['generation:tag:y']);

    expect(client.set).toHaveBeenCalledWith('app:generation:tag:x', expect.any(String), 'EX', 360);
    expect(client.set).toHaveBeenCalledWith('app:generation:tag:y', expect.any(String));
    await expect(store.readGenerations(['generation:tag:x', 'generation:tag:z'])).resolves.toEqual([
      client.strings.get('app:generation:tag:x'),
      null,
    ]);
    expect(client.mget).toHaveBeenCalledTimes(1);
    expect(client.get).not.toHaveBeenCalled();
  });

  it('reads generations on a Redis Cluster with one GET per key, sent together', async () => {
    const client = Object.assign(createFakeRedis(), { isCluster: true });
    const store = new CacheRedisProvider({ type: 'redis-client', client });

    await expect(store.readGenerations(['generation:tag:x', 'generation:tag:y'])).resolves.toEqual([null, null]);
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.mget).not.toHaveBeenCalled();
  });

  it('reads generations on Vercel KV with one MGET, and sets them with their TTL, under its key prefix', async () => {
    const store = new CacheVercelKvProvider({ url: 'https://kv.example', token: 't' });
    mockKvMget.mockResolvedValueOnce(['g-1', null]);

    await store.renewGenerations(['generation:tag:x'], 360);
    await store.renewGenerations(['generation:tag:y']);

    expect(mockKvSet).toHaveBeenCalledWith('cache:generation:tag:x', expect.any(String), { ex: 360 });
    expect(mockKvSet).toHaveBeenCalledWith('cache:generation:tag:y', expect.any(String), undefined);
    await expect(store.readGenerations(['generation:tag:x', 'generation:tag:y'])).resolves.toEqual(['g-1', null]);
    expect(mockKvMget).toHaveBeenCalledWith('cache:generation:tag:x', 'cache:generation:tag:y');
  });
});

describe('cache generation keys', () => {
  const call = { toolName: 't', toolFullName: 'crm.t', identity: undefined, tags: ['x'] };
  const noApp = { callerIdentity: undefined, callingApp: undefined };

  it('covers an entry every caller shares by its tool and call, in its app and in any app, and its tags', () => {
    const keys = generationKeysOfCall({ ...call, input: { b: 1, a: 2 } });

    expect(keys).toEqual([
      'generation:tool:crm.t',
      'generation:any-app:tool:t',
      expect.stringMatching(/^generation:call:[0-9a-f]{64}$/),
      expect.stringMatching(/^generation:any-app:call:[0-9a-f]{64}$/),
      'generation:tag:x',
    ]);
  });

  it('builds the same call key whatever the order of the arguments', async () => {
    const [, , first] = generationKeysOfCall({ ...call, input: { b: [1, { d: 1, c: 2 }], a: 2 } });
    const target = await generationKeysOfTarget(
      { tool: 't', input: { a: 2, b: [1, { c: 2, d: 1 }] } },
      { ...noApp, callingApp: 'crm' },
    );

    expect(target).toEqual([first]);
  });

  it("names the calling app's tool, the app a target names, or the tool in every app", async () => {
    const [inApp, inAnyApp] = generationKeysOfCall({ ...call, input: {} });

    await expect(generationKeysOfTarget('t', { ...noApp, callingApp: 'crm' })).resolves.toEqual([inApp]);
    await expect(
      generationKeysOfTarget({ tool: 't', app: 'crm' }, { ...noApp, callingApp: 'billing' }),
    ).resolves.toEqual([inApp]);
    await expect(
      generationKeysOfTarget({ tool: 't', allApps: true }, { ...noApp, callingApp: 'billing' }),
    ).resolves.toEqual([inAnyApp]);
    await expect(generationKeysOfTarget('t', noApp)).resolves.toEqual([inAnyApp]);
  });

  it('renews each validated call in the app whose tool validated it', async () => {
    const source = {
      ...noApp,
      validatedInputs: async () => [
        { toolFullName: 'crm.t', input: { id: 'a' } },
        { toolFullName: 'shop.t', input: { id: 'b' } },
      ],
    };
    const [, , crmCall] = generationKeysOfCall({ ...call, input: { id: 'a' } });
    const [, , shopCall] = generationKeysOfCall({ ...call, toolFullName: 'shop.t', input: { id: 'b' } });

    await expect(generationKeysOfTarget({ tool: 't', input: { id: 'x' }, allApps: true }, source)).resolves.toEqual([
      crmCall,
      shopCall,
    ]);
  });

  it('has no caller generation to renew for a caller without an identity', async () => {
    const store = { renewGenerations: jest.fn() } as unknown as CacheMemoryProvider;

    await new CacheAccessor(
      store,
      {},
      {
        generationTtl: () => undefined,
        validatedInputs: async (tool, _app, input) => [{ toolFullName: `crm:${tool}`, input }],
      },
    ).invalidate({ caller: 'current' });

    expect(store.renewGenerations).not.toHaveBeenCalled();
  });

  it('does nothing on a store without generations', async () => {
    const store = { setValue: jest.fn() } as unknown as CacheMemoryProvider;

    await expect(
      new CacheAccessor(
        store,
        { authInfo: { clientId: 'a' } },
        {
          generationTtl: () => 60,
          validatedInputs: async (tool, _app, input) => [{ toolFullName: `crm:${tool}`, input }],
        },
      ).invalidate('t'),
    ).resolves.toBeUndefined();
  });
});
