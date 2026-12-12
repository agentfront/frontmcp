/**
 * E2E: the Redis connections FrontMCP opens speak RESP3 on ioredis 6 (BC2-195), and a client the app makes with
 * `protocol: 2` keeps every connection on RESP2, the way out behind a proxy that refuses `HELLO`.
 *
 * Requires Docker for the testcontainers Redis.
 */
import { Redis } from 'ioredis';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
} from '../../../../libs/testing/src/containers/redis-container';
import { DistributedTestCluster } from '../../../../libs/testing/src/server/distributed-test-cluster';
import { initializeSession } from './helpers/mcp-http';

const SKIP = shouldSkipDistributedTests();
const skipIf = (condition: boolean) => (condition ? it.skip : it);
const PROBE = 'redis-protocol-probe';

/**
 * The library, its major and the protocol of each connection one server opens on a fresh Redis, as CLIENT LIST
 * reports them; `client` names the client the app makes (REDIS_CLIENT), else FrontMCP opens its own.
 */
async function serverConnections(client?: string): Promise<string[]> {
  const redis = await startRedisContainer();
  const cluster = new DistributedTestCluster({
    redisUrl: redis.url,
    serverEntry: 'apps/e2e/demo-e2e-distributed/src/main.ts',
    project: 'demo-e2e-distributed',
    env: client ? { REDIS_CLIENT: client } : {},
  });
  const probe = new Redis(redis.url, { connectionName: PROBE });
  try {
    const [node] = await cluster.start(1);
    await initializeSession(node.info.baseUrl);
    const list = (await probe.client('LIST')) as string;
    return list
      .split('\n')
      .filter((line) => line.length > 0 && !line.includes(` name=${PROBE} `))
      .map((line) => {
        const field = (name: string) => new RegExp(` ${name}=(\\S*)`).exec(line)?.[1] ?? '';
        return `${field('lib-name')} ${field('lib-ver').split('.')[0]} resp=${field('resp')}`;
      });
  } finally {
    await probe.quit();
    await cluster.teardown();
    await redis.stop();
  }
}

describe('The Redis protocol of FrontMCP connections', () => {
  skipIf(SKIP)(
    'is RESP3 on ioredis 6',
    async () => {
      const connections = await serverConnections();

      expect(connections.length).toBeGreaterThan(0);
      expect(new Set(connections)).toEqual(new Set(['ioredis 6 resp=3']));
    },
    180_000,
  );

  skipIf(SKIP)(
    'stays RESP2 on every connection from a client made with protocol: 2',
    async () => {
      const connections = await serverConnections('ioredis-resp2');

      expect(connections.length).toBeGreaterThan(0);
      expect(new Set(connections)).toEqual(new Set(['ioredis 6 resp=2']));
    },
    180_000,
  );
});
