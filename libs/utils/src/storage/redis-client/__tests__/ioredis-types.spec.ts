/**
 * The Redis declarations of @frontmcp/utils are typed without ioredis, an optional peer, so that they resolve without
 * it (#1959). The type assertions below fail the `typecheck` target when ioredis's types stop fitting the local ones.
 */
import IORedis, { type Cluster, type Redis, type RedisOptions } from 'ioredis';

import { RedisStorageAdapter } from '../../adapters/redis';
import { type createRedisConnection, type RedisUrlOptions } from '../connection';
import { detectRedisClientKind, missingRedisClientMethods } from '../detect';
import type { FrontMcpRedisClient, RedisClientInput } from '../types';

type AssertTrue<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;

type _RedisIsAnInput = AssertTrue<Assignable<Redis, RedisClientInput>>;
type _ClusterIsAnInput = AssertTrue<Assignable<Cluster, RedisClientInput>>;
type _UrlOptionsAreIoredisOptions = AssertTrue<Assignable<RedisUrlOptions, RedisOptions>>;
type _AdapterClient = AssertTrue<
  Assignable<ReturnType<RedisStorageAdapter['getClient']>, FrontMcpRedisClient | undefined>
>;
type _CreatedClient = AssertTrue<Assignable<ReturnType<typeof createRedisConnection>['client'], FrontMcpRedisClient>>;

describe('the client of a RedisStorageAdapter', () => {
  it('is the ioredis Redis it was given, which a cast narrows back to', async () => {
    const redis = new IORedis({ lazyConnect: true });
    jest.spyOn(redis, 'ping').mockResolvedValue('PONG');
    const adapter = new RedisStorageAdapter({ client: redis });
    await adapter.connect();

    const narrowed = adapter.getClient() as Redis | undefined;

    expect(missingRedisClientMethods(redis)).toEqual([]);
    expect(detectRedisClientKind(narrowed)).toBe('ioredis');
    redis.disconnect();
  });
});
