/**
 * E2E: with allowPerInstanceReplay on a token storage without conditional writes (as Cloudflare KV), maxAgents is
 * counted in that shared storage, not per instance, and an entry id is bound by one instance (#2035). Needs Docker for the testcontainers Redis, and is skipped
 * with SKIP_REDIS_TESTS=1.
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

describeWithRedis('WAG agent cap on a shared storage without conditional writes', () => {
  let redis: RedisContainerInfo | undefined;
  let first: TestServer | undefined;
  let second: TestServer | undefined;
  let key: CryptoKey;
  let env: Record<string, string>;

  function start(): Promise<TestServer> {
    return TestServer.start({ command: SERVER, project: 'demo-e2e-redis', env, startupTimeout: 60000 });
  }

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] });
    redis = await startRedisContainer();
    env = { REDIS_URL: redis.url, WAG_JWKS: jwks, WAG_MAX_AGENTS: '1', WAG_WITHOUT_CONDITIONAL_WRITES: '1' };
    first = await start();
    second = await start();
  }, 180000);

  afterAll(async () => {
    await first?.stop();
    await second?.stop();
    await redis?.stop();
  });

  function grant(sub: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: WIP, sub, aud: ISSUER, jti: `jti-${Math.random()}`, iat: now, exp: now + 120 })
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

  it('refuses a second agent on another instance, and after a restart, while the first keeps its slot', async () => {
    expect((await redeemAt(first, await grant('agent-a'))).status).toBe(200);

    const elsewhere = await redeemAt(second, await grant('agent-b'));
    expect(elsewhere.status).toBe(400);
    expect(String(elsewhere.body['error_description'])).toContain(
      'an administrator of this server must raise the limit',
    );
    expect((await redeemAt(second, await grant('agent-a'))).status).toBe(200);

    await first?.stop();
    first = await start();
    expect((await redeemAt(first, await grant('agent-b'))).status).toBe(400);
    expect((await redeemAt(first, await grant('agent-a'))).status).toBe(200);
  });

  it('starts only one of two instances that bind one entry id to other issuers at the same moment', async () => {
    const started = await Promise.allSettled(
      ['https://one.wip.wag-e2e.example.test', 'https://two.wip.wag-e2e.example.test'].map((issuer) =>
        TestServer.start({
          command: SERVER,
          project: 'demo-e2e-redis',
          env: { ...env, WAG_ENTRY_ISSUER: issuer, REDIS_URL: `${redis?.url}/1` },
          startupTimeout: 60000,
        }),
      ),
    );
    const servers = started.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
    await Promise.all(servers.map((server) => server.stop()));
    expect(servers).toHaveLength(1);
  }, 180000);
});
