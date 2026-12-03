/**
 * The lock a `singleFlight` call takes on a shared store (#1628): Redis and Vercel KV.
 */
import { RELEASE_LOCK_SCRIPT } from '../providers/cache-lock.script';
import CacheRedisProvider from '../providers/cache-redis.provider';
import CacheVercelKvProvider from '../providers/cache-vercel-kv.provider';
import { createFakeRedis } from './fixtures/fake-redis.fixture';

const mockKvSet = jest.fn();
const mockKvEval = jest.fn();

jest.mock('@vercel/kv', () => ({
  createClient: jest.fn(() => ({
    set: mockKvSet,
    get: jest.fn(),
    del: jest.fn(),
    exists: jest.fn(),
    eval: mockKvEval,
  })),
}));

describe('store locks for singleFlight', () => {
  it('takes a Redis lock once, and releases it only with its token', async () => {
    const client = createFakeRedis();
    const store = new CacheRedisProvider({ type: 'redis-client', client, keyPrefix: 'app:' });

    const token = await store.acquireLock('lock:k', 1000);
    await expect(store.acquireLock('lock:k', 1000)).resolves.toBeUndefined();
    await store.releaseLock('lock:k', 'another-token');
    expect(client.strings.has('app:lock:k')).toBe(true);
    await store.releaseLock('lock:k', token as string);

    expect(client.set).toHaveBeenCalledWith('app:lock:k', token, 'PX', 1000, 'NX');
    expect(client.strings.has('app:lock:k')).toBe(false);
  });

  it('takes a Vercel KV lock with NX, and releases it with its token', async () => {
    const store = new CacheVercelKvProvider({ url: 'https://kv.example', token: 't' });
    mockKvSet.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    const token = await store.acquireLock('lock:k', 500);
    await expect(store.acquireLock('lock:k', 500)).resolves.toBeUndefined();
    await store.releaseLock('lock:k', token as string);

    expect(mockKvSet).toHaveBeenCalledWith('cache:lock:k', token, { px: 500, nx: true });
    expect(mockKvEval).toHaveBeenCalledWith(RELEASE_LOCK_SCRIPT, ['cache:lock:k'], [token]);
  });
});
