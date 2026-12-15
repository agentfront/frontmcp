/**
 * E2E: two instances sharing Redis token storage redeem a Workload Authorization Grant once between them. Needs
 * Docker for the testcontainers Redis, and is skipped with SKIP_REDIS_TESTS=1.
 */
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import { JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';
import { expect, TestServer } from '@frontmcp/testing';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';

const SERVER = 'npx tsx apps/e2e/demo-e2e-redis/src/main.wag.ts';
const ISSUER = 'https://mcp.wag-e2e.example.test';
const WIP = 'https://wip.wag-e2e.example.test';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

describeWithRedis('WAG replay across two instances on Redis', () => {
  let redis: RedisContainerInfo | undefined;
  let first: TestServer | undefined;
  let second: TestServer | undefined;
  let key: CryptoKey;

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] });
    redis = await startRedisContainer();
    const env = { REDIS_URL: redis.url, WAG_JWKS: jwks };
    first = await TestServer.start({ command: SERVER, project: 'demo-e2e-redis', env, startupTimeout: 60000 });
    second = await TestServer.start({ command: SERVER, project: 'demo-e2e-redis', env, startupTimeout: 60000 });
  }, 180000);

  afterAll(async () => {
    await first?.stop();
    await second?.stop();
    await redis?.stop();
  });

  function grant(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: WIP, sub: 'agent-7', aud: ISSUER, jti: `jti-${Math.random()}`, iat: now, exp: now + 120 })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'oauth-wag+jwt' })
      .sign(key);
  }

  async function redeemAt(server: TestServer | undefined, assertion: string) {
    const response = await fetch(`${server?.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource: ISSUER }).toString(),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it('refuses at the second instance a grant the first redeemed', async () => {
    const assertion = await grant();
    expect((await redeemAt(first, assertion)).status).toBe(200);
    const replay = await redeemAt(second, assertion);
    expect(replay.status).toBe(400);
    expect(replay.body['error']).toBe('invalid_grant');
    expect(String(replay.body['error_description'])).toContain('already redeemed');
  });

  it('redeems a grant sent to both instances at once exactly once', async () => {
    const assertion = await grant();
    const answers = await Promise.all([redeemAt(first, assertion), redeemAt(second, assertion)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400]);
  });
});
