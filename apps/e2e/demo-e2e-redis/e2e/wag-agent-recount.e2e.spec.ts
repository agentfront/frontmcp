/**
 * E2E: a maxAgents recount whose count write is delayed past another recount, on Redis (#2035). The count carries a
 * generation, so the delayed write never lowers a count that now describes other agents. Needs Docker for the
 * testcontainers Redis, and is skipped with SKIP_REDIS_TESTS=1.
 */
import { admitWagAgent, repairWagAgentCount, WAG_AGENT_COUNT_KEY_PREFIX } from '@frontmcp/auth';
import { createStorage, type StorageAdapter } from '@frontmcp/utils';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

const ENTRY = 'delayed-recount';
const COUNT_KEY = `${WAG_AGENT_COUNT_KEY_PREFIX}${ENTRY}`;

/** `store` whose first count write waits for `meanwhile` before it reaches Redis. */
function delayingTheCountWrite(store: StorageAdapter, meanwhile: () => Promise<void>): StorageAdapter {
  let delayed = false;
  return new Proxy(store, {
    get(target, property) {
      if (property === 'setIfEquals') {
        return async (key: string, expected: string, value: string) => {
          if (key === COUNT_KEY && !delayed) {
            delayed = true;
            await meanwhile();
          }
          return target.setIfEquals?.(key, expected, value);
        };
      }
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

describeWithRedis('WAG maxAgents recount on Redis', () => {
  let redis: RedisContainerInfo | undefined;
  let store: StorageAdapter | undefined;

  beforeAll(async () => {
    redis = await startRedisContainer();
    store = await createStorage({ type: 'redis', redis: { url: redis.url, keyPrefix: 'recount:' }, fallback: 'error' });
  }, 120000);

  afterAll(async () => {
    await store?.disconnect();
    await redis?.stop();
  });

  it('never admits past maxAgents when a recount write lands after another recount', async () => {
    if (!store) throw new Error('no store');
    const shared = store;
    // Two leaked increments next to one admitted agent
    expect(await admitWagAgent(shared, ENTRY, 'agent-a', 3)).toBe('admitted');
    await shared.set(COUNT_KEY, '0:3');

    const otherInstance = async () => {
      // Another instance's recount takes the leaked increments back, then admits two new agents
      await shared.set(COUNT_KEY, '1:1');
      expect(await admitWagAgent(shared, ENTRY, 'agent-b', 3)).toBe('admitted');
      expect(await admitWagAgent(shared, ENTRY, 'agent-c', 3)).toBe('admitted');
    };
    expect(await repairWagAgentCount(delayingTheCountWrite(shared, otherInstance), ENTRY, 3)).toBe(false);

    expect(await shared.get(COUNT_KEY)).toBe('1:3');
    expect(await admitWagAgent(shared, ENTRY, 'agent-d', 3)).toBe('limit');
    expect(await admitWagAgent(shared, ENTRY, 'agent-a', 3)).toBe('admitted');
  });
});
