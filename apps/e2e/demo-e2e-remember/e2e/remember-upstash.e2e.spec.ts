/**
 * E2E: Remember on Upstash (#1870), through a local Upstash REST endpoint in front of a testcontainers Redis, so the
 * store's Lua scripts run in Redis. A write the quota refuses puts the previous owner index entry back with one script,
 * and a write gives its index entry the value's TTL with one script, only while that entry is still its own. A write
 * whose TTL update fails is kept, and its entry still expires, at most an hour after its value.
 * Needs Docker, and is skipped with SKIP_REDIS_TESTS=1.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';
import { startUpstashRest, type UpstashRest } from './helpers/upstash-rest';

const SERVER = 'npx tsx apps/e2e/demo-e2e-remember/src/main.upstash.ts';

/** Whether a command names `key`. */
const touches = (key: string) => (command: string[]) => command.slice(1).includes(key);

(shouldSkipDistributedTests() ? describe.skip : describe)('Remember on Upstash E2E', () => {
  let redis: RedisContainerInfo;
  let upstash: UpstashRest;
  let server: TestServer;
  let client: McpTestClient;

  async function indexKeyOf(key: string): Promise<string> {
    const [indexKey, ...others] = (await upstash.redis.keys('remember:v2:owner:*')).filter((found) =>
      found.endsWith(`%3A${key}`),
    );
    expect(others).toEqual([]);
    return indexKey;
  }

  beforeAll(async () => {
    redis = await startRedisContainer();
    upstash = await startUpstashRest(redis.url);
    server = await TestServer.start({
      command: SERVER,
      project: 'demo-e2e-remember',
      env: { REMEMBER_E2E_UPSTASH_URL: upstash.url, REMEMBER_E2E_UPSTASH_TOKEN: upstash.token },
      startupTimeout: 60000,
    });
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
    }).buildAndConnect();
  }, 120000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await upstash?.stop();
    await redis?.stop();
  });

  it('puts the previous index entry back with one script when the quota refuses a write', async () => {
    expect(await client.tools.call('remember-value', { key: 'draft', value: 'first', ttl: 600 })).toBeSuccessful();
    const indexKey = await indexKeyOf('draft');
    const before = await upstash.redis.get(indexKey);
    const from = upstash.commands.length;

    const refused = await client.tools.call('remember-value', { key: 'draft', value: 'x'.repeat(1000) });

    expect(refused).toBeError('REMEMBER_QUOTA_EXCEEDED');
    expect(await upstash.redis.get(indexKey)).toBe(before);
    const ttl = await upstash.redis.ttl(indexKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600);
    const writes = upstash.commands.slice(from).filter((command) => touches(indexKey)(command) && command[0] !== 'get');
    expect(writes.map(([name]) => name)).toEqual(['set', 'eval']);
    expect(writes[1][1]).toContain("redis.call('SET', KEYS[1], ARGV[2]");
    expect((await client.tools.call('recall-value', { key: 'draft' })).json()).toMatchObject({ value: 'first' });
  });

  it("gives the index entry the value's TTL with one script once the value is written", async () => {
    const from = upstash.commands.length;

    expect(await client.tools.call('remember-value', { key: 'note', value: 'n', ttl: 120 })).toBeSuccessful();

    const indexKey = await indexKeyOf('note');
    const write = upstash.commands.slice(from);
    const valueWrite = write.findIndex(([name, key]) => name === 'set' && key.endsWith(':note'));
    const afterValue = write.slice(valueWrite + 1).filter(touches(indexKey));
    expect(afterValue.map(([name]) => name)).toEqual(['eval']);
    expect(afterValue[0][1]).toContain("redis.call('SET', KEYS[1], ARGV[2]");
    const ttl = await upstash.redis.ttl(indexKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it('keeps a write whose index TTL update failed, and its entry still expires at most an hour after the value', async () => {
    let valueWritten = false;
    upstash.failWhen((command) => {
      if (command[0] === 'set' && command[1].endsWith(':flaky')) valueWritten = true;
      return valueWritten && command.some((part) => part.includes(':v2:owner:'));
    });
    try {
      expect(await client.tools.call('remember-value', { key: 'flaky', value: 'kept', ttl: 120 })).toBeSuccessful();
    } finally {
      upstash.failWhen(() => false);
    }

    expect((await client.tools.call('recall-value', { key: 'flaky' })).json()).toMatchObject({ value: 'kept' });
    const ttl = await upstash.redis.ttl(await indexKeyOf('flaky'));
    expect(ttl).toBeGreaterThan(120);
    expect(ttl).toBeLessThanOrEqual(120 + 3600);
  });
});
