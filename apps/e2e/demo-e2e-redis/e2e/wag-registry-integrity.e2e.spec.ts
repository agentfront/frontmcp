/**
 * E2E: a WAG registry record that an instance cannot trust is unknown, not empty. An older record put back in Redis
 * after the instance read a newer one, and a record whose seal fails, both answer the token endpoint with 503 and an
 * error log, while other issuers keep working; a static entry on such an issuer keeps redeeming its grants (#2035).
 * Needs Docker for the testcontainers Redis, and is skipped with
 * SKIP_REDIS_TESTS=1.
 */
import Redis from 'ioredis';

import { wagRegistryIssuerKey } from '@frontmcp/auth';
import { expect, type TestServer } from '@frontmcp/testing';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';
import {
  afterStaleness,
  grant,
  mcpStatus,
  personToken,
  platformKey,
  redeemAt,
  registry,
  startServer,
  type PlatformKey,
} from './wag-registry.fixture';

const ROLLBACK_WIP = 'https://rollback.wip.wag-registry.example.test';
const CORRUPT_WIP = 'https://corrupt.wip.wag-registry.example.test';
const STEADY_WIP = 'https://steady.wip.wag-registry.example.test';
const MIXED_WIP = 'https://mixed.wip.wag-registry.example.test';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

describeWithRedis('WAG registry records an instance cannot trust, on Redis', () => {
  let redis: RedisContainerInfo | undefined;
  let client: Redis | undefined;
  let writer: TestServer | undefined;
  let reader: TestServer | undefined;
  let key: PlatformKey;
  let rootToken: string;

  beforeAll(async () => {
    key = await platformKey();
    redis = await startRedisContainer();
    client = new Redis(redis.url);
    writer = await startServer({ REDIS_URL: redis.url });
    reader = await startServer({ REDIS_URL: redis.url });
    rootToken = await personToken('root', { roles: ['registry-admin'] });
    const steady = await registry(writer, rootToken, {
      op: 'add',
      entry: { id: 'steady', issuer: STEADY_WIP, jwks: { keys: [key.jwk] } },
    });
    expect(steady.message).toBeUndefined();
  }, 180000);

  afterAll(async () => {
    client?.disconnect();
    await writer?.stop();
    await reader?.stop();
    await redis?.stop();
  });

  /** The Redis key of an issuer's record, under the server's token-storage prefix. */
  async function redisKeyOf(issuer: string): Promise<string> {
    const [found] = (await client?.keys(`*${wagRegistryIssuerKey(issuer)}`)) ?? [];
    if (found === undefined) throw new Error(`no registry record for ${issuer}`);
    return found;
  }

  async function add(id: string, issuer: string): Promise<void> {
    const added = await registry(writer, rootToken, { op: 'add', entry: { id, issuer, jwks: { keys: [key.jwk] } } });
    expect(added.message).toBeUndefined();
  }

  function logsOf(server: TestServer | undefined): string {
    return (server?.getLogs() ?? []).join('\n');
  }

  it('refuses an older record put back after the instance read a newer one, and keeps other issuers working', async () => {
    await add('rollback', ROLLBACK_WIP);
    const redisKey = await redisKeyOf(ROLLBACK_WIP);
    const activeRecord = String(await client?.get(redisKey));
    expect((await redeemAt(reader, await grant(key, { iss: ROLLBACK_WIP }))).status).toBe(200);
    expect((await registry(writer, rootToken, { op: 'disable', id: 'rollback' })).result).toMatchObject({
      status: 'disabled',
    });
    await afterStaleness();
    const disabled = await redeemAt(reader, await grant(key, { iss: ROLLBACK_WIP }));
    expect(disabled.body['error']).toBe('invalid_grant');

    await client?.set(redisKey, activeRecord);
    await afterStaleness();

    const refused = await redeemAt(reader, await grant(key, { iss: ROLLBACK_WIP }));
    expect(refused.status).toBe(503);
    expect(refused.body['error']).toBe('temporarily_unavailable');
    expect(logsOf(reader)).toContain(
      `The WAG registry record of issuer '${ROLLBACK_WIP}' was not used (rollback): it holds revision 1, below ` +
        'revision 2 this instance read or wrote',
    );
    expect((await redeemAt(writer, await grant(key, { iss: ROLLBACK_WIP }))).status).toBe(503);
    expect((await redeemAt(reader, await grant(key, { iss: STEADY_WIP }))).status).toBe(200);
  });

  it('answers a record whose seal fails with 503 and keeps its issued tokens out, while other issuers work', async () => {
    await add('corrupt', CORRUPT_WIP);
    const issued = await redeemAt(reader, await grant(key, { iss: CORRUPT_WIP }));
    expect(issued.status).toBe(200);
    const token = String(issued.body['access_token']);
    expect(await mcpStatus(reader, token)).toBe(200);

    const redisKey = await redisKeyOf(CORRUPT_WIP);
    const sealed = JSON.parse(String(await client?.get(redisKey))) as { body: string; mac: string };
    await client?.set(redisKey, JSON.stringify({ body: sealed.body, mac: 'A'.repeat(sealed.mac.length) }));
    await afterStaleness();

    const refused = await redeemAt(reader, await grant(key, { iss: CORRUPT_WIP }));
    expect(refused.status).toBe(503);
    expect(refused.body['error']).toBe('temporarily_unavailable');
    expect(logsOf(reader)).toContain(
      'was not used (bad_mac): its entries are unknown, and token requests for them fail',
    );
    expect(logsOf(reader)).toContain('WAG redemption failed (replay_store_failed)');
    expect(await mcpStatus(reader, token)).toBe(401);
    expect((await redeemAt(reader, await grant(key, { iss: STEADY_WIP }))).status).toBe(200);

    const listed = await registry(writer, rootToken, { op: 'list' });
    const ids = ((listed.result?.['entries'] ?? []) as Array<{ id: string }>).map((entry) => entry.id);
    expect(ids).toContain('steady');
    expect(ids).not.toContain('corrupt');
    expect((await registry(writer, rootToken, { op: 'get', id: 'corrupt' })).error).toBe('RegistryUnreadableError');
  });

  it("redeems a static entry's grants while its issuer's record cannot be read, and refuses the stored entry's", async () => {
    const stored = await registry(writer, rootToken, {
      op: 'add',
      entry: {
        id: 'mixed-stored',
        issuer: MIXED_WIP,
        jwks: { keys: [key.jwk] },
        match: { claim: 'workspace', value: 'stored' },
      },
    });
    expect(stored.message).toBeUndefined();
    const withStatic = await startServer({
      REDIS_URL: redis?.url ?? '',
      STATIC_WAG_ISSUER: MIXED_WIP,
      STATIC_WAG_JWKS: JSON.stringify({ keys: [key.jwk] }),
      STATIC_WAG_WORKSPACE: 'static',
    });
    try {
      const redisKey = await redisKeyOf(MIXED_WIP);
      const sealed = JSON.parse(String(await client?.get(redisKey))) as { body: string; mac: string };
      await client?.set(redisKey, JSON.stringify({ body: sealed.body, mac: 'A'.repeat(sealed.mac.length) }));
      await afterStaleness();

      const staticGrant = await redeemAt(withStatic, await grant(key, { iss: MIXED_WIP, workspace: 'static' }));
      expect(staticGrant.status).toBe(200);
      const claims = JSON.parse(
        Buffer.from(String(staticGrant.body['access_token']).split('.')[1], 'base64url').toString(),
      );
      expect(claims).toMatchObject({ sub: 'wag:deployed:agent-7' });
      const storedGrant = await redeemAt(withStatic, await grant(key, { iss: MIXED_WIP, workspace: 'stored' }));
      expect(storedGrant.status).toBe(503);
    } finally {
      await withStatic.stop();
    }
  });
});
