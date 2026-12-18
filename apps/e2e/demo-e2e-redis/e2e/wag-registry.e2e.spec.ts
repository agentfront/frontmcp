/**
 * E2E: two instances share a WAG registry on Redis token storage. Needs Docker for the testcontainers Redis, and is
 * skipped with SKIP_REDIS_TESTS=1.
 */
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
  userInfoStatus,
  WIP,
  type PlatformKey,
} from './wag-registry.fixture';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

describeWithRedis('WAG registry across two instances on Redis', () => {
  let redis: RedisContainerInfo | undefined;
  let first: TestServer | undefined;
  let second: TestServer | undefined;
  let key: PlatformKey;
  let rootToken: string;
  let tenantAToken: string;

  beforeAll(async () => {
    key = await platformKey();
    redis = await startRedisContainer();
    first = await startServer({ REDIS_URL: redis.url });
    second = await startServer({ REDIS_URL: redis.url });
    rootToken = await personToken('root', { roles: ['registry-admin'] });
    tenantAToken = await personToken('alice', { org: 'tenant-a' });
  }, 180000);

  afterAll(async () => {
    await first?.stop();
    await second?.stop();
    await redis?.stop();
  });

  it('adds an entry at runtime on one instance and issues its token on the other', async () => {
    const added = await registry(first, rootToken, {
      op: 'add',
      entry: { id: 'platform', issuer: WIP, jwks: { keys: [key.jwk] }, scopes: ['chat.read'], tenant: 'acme' },
    });
    expect(added.message).toBeUndefined();
    expect(added.result).toMatchObject({ entry: { id: 'platform', status: 'active', tenant: 'acme' } });

    const redeemed = await redeemAt(second, await grant(key, { scope: 'chat.read' }));
    expect(redeemed.status).toBe(200);
    expect(redeemed.body['scope']).toBe('chat.read');
    const claims = JSON.parse(Buffer.from(String(redeemed.body['access_token']).split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ sub: 'wag:platform:agent-7', org: 'acme', wag: { entry: 'platform' } });
  });

  it('refuses at the other instance, within maxStalenessSeconds, a new grant and an issued token (at /mcp and /oauth/userinfo) once disabled', async () => {
    const issued = await redeemAt(second, await grant(key));
    expect(issued.status).toBe(200);
    const token = String(issued.body['access_token']);
    expect(await mcpStatus(second, token)).toBe(200);
    expect(await userInfoStatus(second, token)).toBe(200);

    // Nothing is published: every instance reads the record again once maxStalenessSeconds passed
    expect((await registry(first, rootToken, { op: 'disable', id: 'platform' })).result).toMatchObject({
      status: 'disabled',
    });
    await afterStaleness();

    const refused = await redeemAt(second, await grant(key));
    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_grant');
    expect(await mcpStatus(second, token)).toBe(401);
    expect(await userInfoStatus(second, token)).toBe(401);
  });

  it('approves the disabled entry on one instance, and the other issues tokens again', async () => {
    expect((await registry(second, rootToken, { op: 'approve', id: 'platform' })).result).toMatchObject({
      status: 'active',
    });
    await afterStaleness();

    expect((await redeemAt(first, await grant(key))).status).toBe(200);
  });

  it("keeps a tenant-A admin's entry in tenant A and pending until a registry admin approves it", async () => {
    const otherTenant = await registry(first, tenantAToken, {
      op: 'add',
      entry: { id: 'a-platform', issuer: 'https://a.wip.example.test', discovery: true, tenant: 'tenant-b' },
    });
    expect(otherTenant.error).toBe('RegistryValidationError');
    expect(otherTenant.problems).toEqual(["tenant must be the caller's tenant"]);
    const mapped = await registry(first, tenantAToken, {
      op: 'add',
      entry: { id: 'a-platform', issuer: 'https://a.wip.example.test', discovery: true, audTenants: { x: 'tenant-b' } },
    });
    expect(mapped.problems).toEqual(["every audTenants value must be the caller's tenant"]);
    const jwks = await registry(first, tenantAToken, {
      op: 'add',
      entry: { id: 'a-platform', issuer: 'https://a.wip.example.test', jwks: { keys: [key.jwk] } },
    });
    expect(jwks.problems).toEqual(["a tenant administrator's entry takes its keys by discovery: true only"]);

    const added = await registry(first, tenantAToken, {
      op: 'add',
      entry: { id: 'a-platform', issuer: 'https://a.wip.example.test', discovery: true },
    });
    expect(added.result).toMatchObject({
      entry: { status: 'pending', tenant: 'tenant-a' },
      activationValue: expect.any(String),
    });
    expect((await registry(second, tenantAToken, { op: 'approve', id: 'a-platform' })).error).toBe(
      'RegistryForbiddenError',
    );
    expect((await registry(second, rootToken, { op: 'approve', id: 'a-platform' })).result).toMatchObject({
      status: 'active',
      tenant: 'tenant-a',
    });
  });

  it('takes exactly one of two overlapping entries added at once on the two instances', async () => {
    const entry = (id: string) => ({ id, issuer: 'https://race.wip.example.test', jwks: { keys: [key.jwk] } });
    const answers = await Promise.all([
      registry(first, rootToken, { op: 'add', entry: entry('race-a') }),
      registry(second, rootToken, { op: 'add', entry: entry('race-b') }),
    ]);

    expect(answers.filter((answer) => answer.result).length).toBe(1);
    expect(answers.filter((answer) => answer.error === 'RegistryValidationError').length).toBe(1);
  });

  it('refuses a caller that is not a person', async () => {
    const agentToken = String((await redeemAt(first, await grant(key))).body['access_token']);
    const answer = await registry(first, agentToken, { op: 'list' });
    expect(answer.error).toBe('RegistryForbiddenError');
  });

  it('disables a stored entry that a static entry deployed later overlaps, and logs both', async () => {
    await second?.stop();
    second = await startServer({
      REDIS_URL: redis?.url ?? '',
      STATIC_WAG_ISSUER: WIP,
      STATIC_WAG_JWKS: JSON.stringify({ keys: [key.jwk] }),
    });

    expect((second?.getLogs() ?? []).join('\n')).toContain(
      "WAG registry entry 'platform' overlaps the auth.assertionGrants entry 'deployed'",
    );
    expect((await registry(first, rootToken, { op: 'get', id: 'platform' })).result).toMatchObject({
      status: 'disabled',
    });
    // The static entry takes the issuer's grants on the instance that has it
    const redeemed = await redeemAt(second, await grant(key));
    expect(redeemed.status).toBe(200);
    expect(
      JSON.parse(Buffer.from(String(redeemed.body['access_token']).split('.')[1], 'base64url').toString()),
    ).toMatchObject({ sub: 'wag:deployed:agent-7' });
  });
});
