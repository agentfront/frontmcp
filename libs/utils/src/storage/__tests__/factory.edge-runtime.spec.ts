/** How a store of `type: 'auto'` is picked on Vercel's edge runtime: the browser build, with a process.env and no TCP. */
jest.mock('#env', () => jest.requireActual('../../env/browser-env'));
jest.mock('#runtime-context', () => jest.requireActual('../../env/browser-runtime-context'));

const openedRedis = jest.fn();
const openedUpstash = jest.fn();

jest.mock('../adapters/redis', () => ({
  RedisStorageAdapter: class {
    constructor() {
      openedRedis();
      throw new Error('no TCP here');
    }
  },
}));
jest.mock('../adapters/upstash', () => {
  const { MemoryStorageAdapter } = jest.requireActual('../adapters/memory');
  return {
    UpstashStorageAdapter: class extends MemoryStorageAdapter {
      constructor() {
        super();
        openedUpstash();
      }
    },
  };
});

const KV = { KV_REST_API_URL: 'https://kv.example.com', KV_REST_API_TOKEN: 'a-made-up-token' };
const UPSTASH = { UPSTASH_REDIS_REST_URL: 'https://kv.example.com', UPSTASH_REDIS_REST_TOKEN: 'a-made-up-token' };

describe('auto-detection on an edge runtime', () => {
  const savedEnv = process.env;
  const runtime = globalThis as { EdgeRuntime?: string };
  let warn: jest.SpyInstance;

  beforeEach(() => {
    runtime.EdgeRuntime = 'edge-runtime';
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.clearAllMocks();
  });

  afterEach(() => {
    delete runtime.EdgeRuntime;
    process.env = savedEnv;
    warn.mockRestore();
  });

  /** The factory of a newly started server with only these variables. */
  function factoryWith(env: Record<string, string>): typeof import('../factory') {
    process.env = { NODE_ENV: 'production', ...env };
    let factory: typeof import('../factory') | undefined;
    jest.isolateModules(() => {
      factory = require('../factory');
    });
    if (!factory) throw new Error('the storage factory did not load');
    return factory;
  }

  it.each([
    ['REDIS_URL', 'redis://redis.example.com'],
    ['REDIS_HOST', 'redis.example.com'],
  ])('passes over %s, with one warning for all stores that says what works', async (name, value) => {
    const { createStorage, getDetectedStorageType } = factoryWith({ [name]: value });

    const stores = [await createStorage(), await createStorage({ type: 'auto', fallback: 'error' })];

    expect(getDetectedStorageType()).toBe('memory');
    await expect(Promise.all(stores.map((store) => store.ping()))).resolves.toEqual([true, true]);
    expect(openedRedis).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([[expect.stringContaining(`${name} is not used`)]]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN'));
    await Promise.all(stores.map((store) => store.disconnect()));
  });

  it('uses Upstash with both of its variables, but not in a page with a process of its own', async () => {
    const env = { ...UPSTASH, REDIS_URL: 'redis://redis.example.com' };

    const onEdge = await factoryWith(env).createStorage({ type: 'auto' });
    expect(openedUpstash).toHaveBeenCalledTimes(1);

    delete runtime.EdgeRuntime;
    const inPage = await factoryWith(env).createStorage({ type: 'auto' });
    expect(openedUpstash).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    await Promise.all([onEdge.disconnect(), inPage.disconnect()]);
  });

  it.each([
    ['alone', {}],
    ['beside REDIS_URL, which it cannot use', { REDIS_URL: 'redis://redis.example.com' }],
  ])('refuses the variables of Vercel KV %s, as on Node', async (_case, others) => {
    const { createStorage } = factoryWith({ ...KV, ...others });

    await expect(createStorage({ type: 'auto' })).rejects.toThrow('BC2-052');
  });
});
