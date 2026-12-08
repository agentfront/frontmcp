/**
 * E2E: the retention sweep deletes a value only while it still holds what the sweep read (#1847), on a real server:
 * a value replaced between the sweep's read and its delete survives on Remember's memory store and on the generic
 * store over memory, SQLite and Redis. The Redis run needs Docker for the testcontainers Redis, and is skipped with
 * SKIP_REDIS_TESTS=1.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';

const SERVER = 'npx tsx apps/e2e/demo-e2e-remember/src/main.shared-store.ts';

type Store = 'remember memory' | 'generic memory' | 'generic SQLite' | 'generic Redis';

const stores: Store[] = ['remember memory', 'generic memory', 'generic SQLite'];
if (!shouldSkipDistributedTests()) stores.push('generic Redis');

describe.each(stores)('Remember compare-and-delete E2E (%s)', (store) => {
  let server: TestServer;
  let client: McpTestClient;
  let dir: string | undefined;
  let redis: RedisContainerInfo | undefined;

  beforeAll(async () => {
    const env: Record<string, string> = {};
    if (store === 'remember memory') env['REMEMBER_E2E_STORE'] = 'memory';
    if (store === 'generic SQLite') {
      dir = mkdtempSync(join(tmpdir(), 'remember-cad-e2e-'));
      env['REMEMBER_E2E_SQLITE'] = join(dir, 'remember.sqlite');
    }
    if (store === 'generic Redis') {
      redis = await startRedisContainer();
      env['REMEMBER_E2E_REDIS_URL'] = redis.url;
    }
    server = await TestServer.start({ command: SERVER, project: 'demo-e2e-remember', env, startupTimeout: 60000 });
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
    }).buildAndConnect();
  }, 120000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await redis?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a value replaced between the sweep reading it and deleting it, and sweeps the value nobody replaced', async () => {
    expect(await client.tools.call('remember-value', { key: 'draft', value: 'old' })).toBeSuccessful();
    expect(await client.tools.call('remember-value', { key: 'note', value: 'stale' })).toBeSuccessful();

    const swept = await client.tools.call('sweep-racing-replace', { key: 'draft', replacement: 'fresh' });

    expect(swept.json()).toEqual({ compareAndDelete: true, replaced: true });
    const recall = async (key: string) => (await client.tools.call('recall-value', { key })).json<{ value: unknown }>();
    expect(await recall('draft')).toMatchObject({ value: 'fresh' });
    expect(await recall('note')).toMatchObject({ value: null });
  });
});
