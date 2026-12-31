/**
 * E2E: the one-time reindex (#1846). A server keeps Remember values the way a server before 2.0 left them, with no owner
 * index; the upgraded server, with a quota, retention and `reindex`, indexes them in its `remember-reindex` duty, on
 * Redis and on the generic store over SQLite, which inserts in one step (#1870), so the quota counts them, and erasure
 * removes them with their index entries. The Redis run needs Docker, and is skipped with SKIP_REDIS_TESTS=1.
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

const SERVER = 'npx tsx apps/e2e/demo-e2e-remember/src/main.reindex.ts';
const SESSION = 'e2e-session-before-2-0';
const USER = 'e2e-user-before-2-0';

describe('Remember reindex E2E', () => {
  let dir: string;
  let env: Record<string, string>;
  let redis: RedisContainerInfo | undefined;
  let server: TestServer | undefined;
  let client: McpTestClient | undefined;

  async function start(phase: 'seed' | 'upgraded'): Promise<McpTestClient> {
    await client?.disconnect();
    await server?.stop();
    server = await TestServer.start({
      command: SERVER,
      project: 'demo-e2e-remember',
      env: { ...env, REMEMBER_E2E_PHASE: phase },
      startupTimeout: 60000,
    });
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
    }).buildAndConnect();
    return client;
  }

  async function indexed(mcp: McpTestClient, owner: string): Promise<number> {
    return (await mcp.tools.call('owner-index', { owner })).json<{ entries: number }>().entries;
  }

  async function waitForIndexed(mcp: McpTestClient, owner: string, entries: number): Promise<number> {
    const deadline = Date.now() + 20_000;
    let found = await indexed(mcp, owner);
    while (found < entries && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      found = await indexed(mcp, owner);
    }
    return found;
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'remember-reindex-e2e-'));
  });

  beforeEach(() => {
    env = { REMEMBER_E2E_SQLITE: join(dir, `${Date.now()}.sqlite`), REMEMBER_SECRET: 'remember-reindex-e2e-secret' };
  });

  afterEach(async () => {
    await client?.disconnect();
    await server?.stop();
    await redis?.stop();
    client = server = redis = undefined;
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  (shouldSkipDistributedTests() ? it.skip : it)(
    'indexes values stored before 2.0 on Redis, so the quota counts them and erasure removes them',
    async () => {
      redis = await startRedisContainer();
      env = { ...env, REMEMBER_E2E_REDIS_HOST: redis.host, REMEMBER_E2E_REDIS_PORT: String(redis.port) };
      const seeding = await start('seed');
      expect(await seeding.tools.call('seed-values', { sessionId: SESSION, userId: USER })).toBeSuccessful();
      expect(await indexed(seeding, `session:${SESSION}`)).toBe(0);

      const upgraded = await start('upgraded');

      expect(await waitForIndexed(upgraded, `session:${SESSION}`, 2)).toBe(2);
      expect(await waitForIndexed(upgraded, `user:${USER}`, 1)).toBe(1);
      const third = await upgraded.tools.call('remember-as', { sessionId: SESSION, key: 'third', value: 'x' });
      expect(third).toBeError('REMEMBER_QUOTA_EXCEEDED');

      const erasedSession = await upgraded.tools.call('erase-owner', { sessionId: SESSION });
      const erasedUser = await upgraded.tools.call('erase-owner', { userId: USER });
      expect(erasedSession.json<{ erased: number }>().erased).toBe(2);
      expect(erasedUser.json<{ erased: number }>().erased).toBe(1);
      expect(await indexed(upgraded, `session:${SESSION}`)).toBe(0);
      expect(await indexed(upgraded, `user:${USER}`)).toBe(0);
      expect(
        await upgraded.tools.call('remember-as', { sessionId: SESSION, key: 'third', value: 'x' }),
      ).toBeSuccessful();
    },
    120000,
  );

  it('indexes values stored before 2.0 on the generic store over SQLite, so the quota counts them', async () => {
    const seeding = await start('seed');
    expect(await seeding.tools.call('seed-values', { sessionId: SESSION, userId: USER })).toBeSuccessful();

    const upgraded = await start('upgraded');

    expect(await waitForIndexed(upgraded, `session:${SESSION}`, 2)).toBe(2);
    expect(await waitForIndexed(upgraded, `user:${USER}`, 1)).toBe(1);
    const third = await upgraded.tools.call('remember-as', { sessionId: SESSION, key: 'third', value: 'x' });
    expect(third).toBeError('REMEMBER_QUOTA_EXCEEDED');
    const erased = await upgraded.tools.call('erase-owner', { sessionId: SESSION });
    expect(erased.json<{ erased: number }>().erased).toBe(2);
    expect(await indexed(upgraded, `session:${SESSION}`)).toBe(0);
  }, 120000);

  it('counts the values under the prefix of 1.x, each once, when a new value replaces one', async () => {
    const seeding = await start('seed');
    const seeded = await seeding.tools.call('seed-values', { sessionId: SESSION, userId: USER, earlier: true });
    expect(seeded).toBeSuccessful();

    const upgraded = await start('upgraded');
    const remember = (key: string) => upgraded.tools.call('remember-as', { sessionId: SESSION, key, value: 'x' });

    expect(await waitForIndexed(upgraded, `session:${SESSION}`, 2)).toBe(2);
    expect(await remember('third')).toBeError('REMEMBER_QUOTA_EXCEEDED');
    expect(await remember('note')).toBeSuccessful();
    expect(await remember('third')).toBeError('REMEMBER_QUOTA_EXCEEDED');
    const erased = await upgraded.tools.call('erase-owner', { sessionId: SESSION });
    expect(erased.json<{ erased: number }>().erased).toBe(3);
    expect(await remember('third')).toBeSuccessful();
  }, 120000);
});
