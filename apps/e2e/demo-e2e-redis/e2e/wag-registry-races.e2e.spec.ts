/**
 * E2E: concurrent WAG registry writes on Redis and on Upstash (a local Upstash REST endpoint in front of the same
 * testcontainers Redis, so its compare-and-set scripts run in Redis). Eight writers, each its own registry instance,
 * add to and update one issuer record, disable entries while others update them, and add one id twice. Every backend
 * must lose no update, keep one record per issuer and let one of two same-id adds win; the Cloudflare e2e runs the
 * same races on D1 and the Durable Object store. A memory store whose compare-and-set reads and writes in two steps
 * shows the races catch a lost update. Needs Docker, and is skipped with SKIP_REDIS_TESTS=1.
 */
import { createStorage, MemoryStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';
import {
  runWagRegistryRaces,
  wagRegistryRaceExpectation,
} from '../../demo-e2e-cloudflare/fixture-stores/src/wag-registry-races';
import { startUpstashRest, type UpstashRest } from '../../demo-e2e-remember/e2e/helpers/upstash-rest';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

describeWithRedis('WAG registry concurrent writes on Redis and Upstash', () => {
  let redis: RedisContainerInfo | undefined;
  let upstash: UpstashRest | undefined;
  const stores: StorageAdapter[] = [];

  beforeAll(async () => {
    redis = await startRedisContainer();
    upstash = await startUpstashRest(redis.url);
  }, 120000);

  afterAll(async () => {
    for (const store of stores) await store.disconnect();
    await upstash?.stop();
    await redis?.stop();
  });

  async function connected(store: Promise<StorageAdapter>): Promise<StorageAdapter> {
    const adapter = await store;
    stores.push(adapter);
    return adapter;
  }

  it('loses no update and lets one of two same-id adds win on Redis', async () => {
    const store = await connected(
      createStorage({ type: 'redis', redis: { url: redis?.url ?? '', keyPrefix: 'races:' }, fallback: 'error' }),
    );

    const summary = await runWagRegistryRaces(store, 'redis');

    expect(summary).toEqual(wagRegistryRaceExpectation('redis'));
  });

  it('loses no update and lets one of two same-id adds win on Upstash', async () => {
    const store = await connected(
      createStorage({
        type: 'upstash',
        upstash: { url: upstash?.url ?? '', token: upstash?.token ?? '', keyPrefix: 'races:' },
        fallback: 'error',
      }),
    );
    const from = upstash?.commands.length ?? 0;

    const summary = await runWagRegistryRaces(store, 'upstash');

    expect(summary).toEqual(wagRegistryRaceExpectation('upstash'));
    // Each compare-and-set ran as one script in Redis, so a lost race shows as a refused set, not a lost update
    const scripts = (upstash?.commands ?? []).slice(from).filter(([name]) => name === 'eval');
    expect(scripts.length).toBeGreaterThan(0);
  });

  it('catches a compare-and-set that reads and writes in two steps', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    stores.push(store);
    const twoStepStore = new Proxy(store, {
      get(target, property) {
        if (property !== 'setIfEquals') return Reflect.get(target, property, target);
        return async (key: string, expected: string, value: string) => {
          const current = await target.get(key);
          await new Promise((resolve) => setTimeout(resolve, 1));
          if (current !== expected) return false;
          await target.set(key, value);
          return true;
        };
      },
    });

    const summary = await runWagRegistryRaces(twoStepStore, 'two-step');

    expect(summary.updates.patched).toBeLessThan(summary.updates.fulfilled);
  });
});
