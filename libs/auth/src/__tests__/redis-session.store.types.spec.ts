/**
 * RedisSessionStore is typed without ioredis, an optional peer, so that its declarations resolve without it (#1959).
 * The type assertions below fail the `typecheck` target when ioredis's types stop fitting the local ones.
 */
import IORedis, { type Cluster, type Redis } from 'ioredis';

import type { FrontMcpRedisClient } from '@frontmcp/utils';

import { RedisSessionStore } from '../session/redis-session.store';

type AssertTrue<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;
type StoreConfig = ConstructorParameters<typeof RedisSessionStore>[0];

type _TakesARedis = AssertTrue<Assignable<{ redis: Redis }, StoreConfig>>;
type _TakesACluster = AssertTrue<Assignable<{ redis: Cluster }, StoreConfig>>;
type _GivesItsClient = AssertTrue<
  Assignable<ReturnType<RedisSessionStore['getRedisClient']>, FrontMcpRedisClient | undefined>
>;

describe('RedisSessionStore with an ioredis Redis', () => {
  it('gives back the client it was given, which a cast narrows back to', async () => {
    const redis = new IORedis({ lazyConnect: true });
    jest.spyOn(redis, 'ping').mockResolvedValue('PONG');
    const store = new RedisSessionStore({ redis });

    expect(await store.ping()).toBe(true);
    const narrowed = store.getRedisClient() as Redis | undefined;
    expect(typeof narrowed?.hgetall).toBe('function');
    redis.disconnect();
  });
});
