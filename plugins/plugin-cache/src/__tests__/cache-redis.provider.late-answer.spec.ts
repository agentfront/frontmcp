/**
 * What the Redis store does about a command that failed. Redis can still carry out one that gave up, once it answers
 * again, and does not carry out one it refused. Over the real client, with a Redis on 127.0.0.1.
 */
import { Redis } from 'ioredis';

import CacheRedisProvider from '../providers/cache-redis.provider';
import { createFakeRedis } from './fixtures/fake-redis.fixture';
import { startTcpRedis } from './fixtures/tcp-redis.fixture';

describe('a command that Redis carries out after it gave up', () => {
  let redis: Awaited<ReturnType<typeof startTcpRedis>>;
  let store: CacheRedisProvider;

  beforeEach(async () => {
    redis = await startTcpRedis();
    store = new CacheRedisProvider({
      type: 'redis',
      config: { host: '127.0.0.1', port: redis.port, commandTimeout: 500 },
    });
    // The limit runs for the time to connect as well, so the first commands can give up on a busy machine
    const answered = () =>
      store.getValue('ready').then(
        () => true,
        () => false,
      );
    while (!(await answered()));
  });

  afterEach(async () => {
    await store.close().catch(() => undefined);
    await redis.stop();
  });

  it('gives back a lock it was granted, so the next call takes it', async () => {
    redis.hold();
    await expect(store.acquireLock('lock:k', 10_000)).rejects.toThrow('Command timed out');
    redis.release();

    await expect(store.acquireLock('lock:k', 10_000)).resolves.toEqual(expect.any(String));
  });

  it.each([60, undefined])('drops the result it stored, with a TTL of %p', async (ttlSeconds) => {
    redis.hold();
    await expect(store.setValue('k', { rate: 1 }, ttlSeconds)).rejects.toThrow('Command timed out');
    redis.release();

    await expect(store.getValue('k')).resolves.toBeUndefined();
  });

  it('keeps a generation it renewed, which hides older entries as any new one does', async () => {
    await store.renewGenerations(['generation:tag:x'], 60);
    const [before] = await store.readGenerations(['generation:tag:x']);
    redis.hold();
    await expect(store.renewGenerations(['generation:tag:x'], 60)).rejects.toThrow('Command timed out');
    redis.release();

    const [after] = await store.readGenerations(['generation:tag:x']);
    expect(after).toEqual(expect.any(String));
    expect(after).not.toBe(before);
  });
});

describe('a command that Redis carried out, and whose answer a lost connection cut off', () => {
  let redis: Awaited<ReturnType<typeof startTcpRedis>>;
  let store: CacheRedisProvider;

  beforeEach(async () => {
    redis = await startTcpRedis();
    store = new CacheRedisProvider({ type: 'redis', config: { host: '127.0.0.1', port: redis.port } });
    await store.setValue('ready', true);
    redis.loseAnswers();
  });

  afterEach(async () => {
    await store.close();
    await redis.stop();
  });

  /** Waits until Redis has carried out the command that sets `key`. */
  async function untilSet(key: string): Promise<void> {
    while (!redis.strings.has(key)) await new Promise((settle) => setTimeout(settle, 5));
  }

  it('fails for a lock, which is given back', async () => {
    const taken = expect(store.acquireLock('lock:k', 10_000)).rejects.toThrow(
      'Command aborted due to connection close',
    );
    await untilSet('lock:k');
    await redis.stop();
    await redis.start();
    await taken;

    await expect(store.acquireLock('lock:k', 10_000)).resolves.toEqual(expect.any(String));
  });

  it('fails for a generation, and leaves the one another server renewed meanwhile', async () => {
    const renewed = expect(store.renewGenerations(['generation:tag:x'], 60)).rejects.toThrow(
      'Command aborted due to connection close',
    );
    await untilSet('generation:tag:x');
    await redis.stop();
    redis.strings.set('generation:tag:x', 'of another server');
    await redis.start();
    await renewed;

    await expect(store.readGenerations(['generation:tag:x'])).resolves.toEqual(['of another server']);
  });
});

describe('a command that failed, when Redis takes the next one neither', () => {
  it.each([
    ['a result', 'del', (store: CacheRedisProvider) => store.setValue('k', { rate: 1 }, 60)],
    ['a lock', 'eval', (store: CacheRedisProvider) => store.acquireLock('lock:k', 10_000)],
  ] as const)('rejects with its own reason, for %s', async (_what, undoneBy, write) => {
    const client = createFakeRedis();
    client.set.mockRejectedValueOnce(new Error('Command timed out'));
    client[undoneBy].mockRejectedValueOnce(new Error('Connection is closed.'));

    await expect(write(new CacheRedisProvider({ type: 'redis-client', client }))).rejects.toThrow('Command timed out');
    expect(client[undoneBy]).toHaveBeenCalledTimes(1);
  });
});

describe('a lock whose command the client sends again after a lost connection', () => {
  let redis: Awaited<ReturnType<typeof startTcpRedis>>;
  let close: () => Promise<unknown>;

  beforeEach(async () => {
    redis = await startTcpRedis();
  });

  afterEach(async () => {
    await close();
    await redis.stop();
  });

  const stores: Array<[client: string, storeOn: (port: number) => CacheRedisProvider]> = [
    [
      'the cluster client of the plugin',
      (port) => {
        const store = new CacheRedisProvider({ type: 'redis', config: { host: '127.0.0.1', port, cluster: true } });
        close = () => store.close();
        return store;
      },
    ],
    [
      'a client of the app',
      (port) => {
        const client = new Redis({ host: '127.0.0.1', port });
        close = () => client.quit();
        return new CacheRedisProvider({ type: 'redis-client', client });
      },
    ],
  ];
  it.each(stores)('is held by the call that took it, with %s', async (_client, storeOn) => {
    const store = storeOn(redis.port);
    await store.setValue('ready', true);
    redis.loseAnswers();
    const taken = store.acquireLock('lock:k', 10_000);
    while (!redis.strings.has('lock:k')) await new Promise((settle) => setTimeout(settle, 5));
    await redis.stop();
    await redis.start();

    await expect(taken).resolves.toBe(redis.strings.get('lock:k'));
    await expect(store.acquireLock('lock:k', 10_000)).resolves.toBeUndefined();
  });
});

describe('a value that Redis refuses', () => {
  const refusal = "OOM command not allowed when used memory > 'maxmemory'.";

  it('leaves the entry from before', async () => {
    const redis = await startTcpRedis();
    const store = new CacheRedisProvider({ type: 'redis', config: { host: '127.0.0.1', port: redis.port } });
    await store.setValue('k', { rate: 1 }, 60);
    redis.refuse(refusal);

    await expect(store.setValue('k', { rate: 1 }, 60)).rejects.toThrow('OOM');
    await expect(store.getValue('k')).resolves.toEqual({ rate: 1 });

    await store.close();
    await redis.stop();
  });

  it('leaves it with a client whose errors have no name of their own, as those of node-redis', async () => {
    const client = createFakeRedis();
    const store = new CacheRedisProvider({ type: 'redis-client', client });
    await store.setValue('k', { rate: 1 }, 60);
    client.set.mockRejectedValueOnce(new Error(refusal));

    await expect(store.setValue('k', { rate: 1 }, 60)).rejects.toThrow('OOM');
    await expect(store.getValue('k')).resolves.toEqual({ rate: 1 });
  });
});
