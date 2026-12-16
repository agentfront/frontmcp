/**
 * E2E: JWT_SECRET is rotated on instances that share a WAG registry on Redis. An instance with the new secret and
 * registry.previousSecrets reads a record the old secret sealed and seals it again, so an instance with the new secret
 * alone reads it. Needs Docker for the testcontainers Redis, and is skipped with SKIP_REDIS_TESTS=1.
 */
import { randomBytes } from 'node:crypto';

import { expect, type TestServer } from '@frontmcp/testing';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';
import {
  afterStaleness,
  grant,
  personToken,
  platformKey,
  redeemAt,
  registry,
  startServer,
  WIP,
  type PlatformKey,
} from './wag-registry.fixture';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

describeWithRedis('WAG registry across a JWT_SECRET rotation on Redis', () => {
  const oldSecret = randomBytes(32).toString('hex');
  const newSecret = randomBytes(32).toString('hex');
  let redis: RedisContainerInfo | undefined;
  let oldInstance: TestServer | undefined;
  let rotatedInstance: TestServer | undefined;
  let newInstance: TestServer | undefined;
  let key: PlatformKey;

  beforeAll(async () => {
    key = await platformKey();
    redis = await startRedisContainer();
    oldInstance = await startServer({ REDIS_URL: redis.url, JWT_SECRET: oldSecret });
    rotatedInstance = await startServer({
      REDIS_URL: redis.url,
      JWT_SECRET: newSecret,
      WAG_REGISTRY_PREVIOUS_SECRETS: oldSecret,
    });
    newInstance = await startServer({ REDIS_URL: redis.url, JWT_SECRET: newSecret });
  }, 240000);

  afterAll(async () => {
    await oldInstance?.stop();
    await rotatedInstance?.stop();
    await newInstance?.stop();
    await redis?.stop();
  });

  function logsOf(server: TestServer | undefined): string {
    return (server?.getLogs() ?? []).join('\n');
  }

  it('reads an entry the old secret sealed with previousSecrets, seals it again, and then without them', async () => {
    const oldAdmin = await personToken('root', { roles: ['registry-admin'] }, oldSecret);
    const added = await registry(oldInstance, oldAdmin, {
      op: 'add',
      entry: { id: 'rotated', issuer: WIP, jwks: { keys: [key.jwk] } },
    });
    expect(added.message).toBeUndefined();

    const unknown = await redeemAt(newInstance, await grant(key));
    expect(unknown.status).toBe(503);

    const redeemed = await redeemAt(rotatedInstance, await grant(key));
    expect(redeemed.status).toBe(200);
    expect(logsOf(rotatedInstance)).toContain(
      'auth.assertionGrants.registry.previousSecrets holds 1 previous secret(s): registry records sealed with one are',
    );
    expect(logsOf(rotatedInstance)).toContain(
      `The WAG registry record of issuer '${WIP}' was sealed with one of registry.previousSecrets; it is sealed again`,
    );

    await afterStaleness();
    expect((await redeemAt(newInstance, await grant(key))).status).toBe(200);
    const newAdmin = await personToken('root', { roles: ['registry-admin'] }, newSecret);
    expect((await registry(newInstance, newAdmin, { op: 'get', id: 'rotated' })).result).toMatchObject({
      id: 'rotated',
      status: 'active',
    });

    for (const server of [oldInstance, rotatedInstance, newInstance]) {
      expect(logsOf(server)).not.toContain(oldSecret);
      expect(logsOf(server)).not.toContain(newSecret);
    }
  });

  it('says at startup, once every issuer and id record is sealed with the new secret, that previousSecrets can go', async () => {
    const restarted = await startServer({
      REDIS_URL: redis?.url ?? '',
      JWT_SECRET: newSecret,
      WAG_REGISTRY_PREVIOUS_SECRETS: oldSecret,
    });
    const sealed = 'Every WAG registry record is sealed with JWT_SECRET: registry.previousSecrets is no longer needed';
    try {
      const deadline = Date.now() + 10_000;
      while (!logsOf(restarted).includes(sealed) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(logsOf(restarted)).toContain(sealed);
    } finally {
      await restarted.stop();
    }
  }, 120000);
});
