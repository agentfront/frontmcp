/**
 * E2E: an entry's agent count on Redis recovers a slot a failed admission left behind. Needs Docker for the
 * testcontainers Redis, and is skipped with SKIP_REDIS_TESTS=1.
 */
import Redis from 'ioredis';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import { JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';
import { serverKeyPart } from '@frontmcp/sdk';
import { expect, TestServer } from '@frontmcp/testing';
import { sha256Base64url } from '@frontmcp/utils';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';

const SERVER = 'npx tsx apps/e2e/demo-e2e-redis/src/main.wag.ts';
const ISSUER = 'https://mcp.wag-e2e.example.test';
const WIP = 'https://wip.wag-e2e.example.test';
// The server's tokenStorage.redis.keyPrefix, and the part that names the server
const KEY_PREFIX = `wag-e2e:wag:${serverKeyPart('Demo E2E Redis WAG')}:`;
const COUNT_KEY = `${KEY_PREFIX}wag-agent-count:platform`;

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

describeWithRedis('WAG agent cap on Redis', () => {
  let redis: RedisContainerInfo | undefined;
  let client: Redis | undefined;
  let server: TestServer | undefined;
  let key: CryptoKey;

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] });
    redis = await startRedisContainer();
    client = new Redis(redis.url);
    const env = { REDIS_URL: redis.url, WAG_JWKS: jwks, WAG_MAX_AGENTS: '1' };
    server = await TestServer.start({ command: SERVER, project: 'demo-e2e-redis', env, startupTimeout: 60000 });
  }, 180000);

  afterAll(async () => {
    await server?.stop();
    client?.disconnect();
    await redis?.stop();
  });

  function grant(sub: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: WIP, sub, aud: ISSUER, jti: `jti-${Math.random()}`, iat: now, exp: now + 120 })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'oauth-wag+jwt' })
      .sign(key);
  }

  async function redeem(assertion: string) {
    const response = await fetch(`${server?.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource: ISSUER }).toString(),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it('admits a new agent under maxAgents: 1 after a leaked slot, and still refuses a second', async () => {
    // A slot counted by an admission that died before it recorded its agent
    await client?.set(COUNT_KEY, '1');

    const first = await redeem(await grant('agent-new'));
    expect(first.status).toBe(200);
    expect(await client?.get(COUNT_KEY)).toBe('1:1');
    expect(await client?.get(`${KEY_PREFIX}wag-agent:platform:${sha256Base64url('agent-new')}`)).toBe('admitted');
    expect(await client?.ttl(`${KEY_PREFIX}wag-agent:platform:${sha256Base64url('agent-new')}`)).toBe(-1);

    const second = await redeem(await grant('agent-other'));
    expect(second.status).toBe(400);
    expect(String(second.body['error_description'])).toContain('an administrator of this server must raise the limit');
    expect((await redeem(await grant('agent-new'))).status).toBe(200);
  });

  it('asks the platform to retry while another request is admitting the same agent', async () => {
    await client?.set(`${KEY_PREFIX}wag-agent:platform:${sha256Base64url('agent-busy')}`, 'reserving:other', 'EX', 60);
    const response = await fetch(`${server?.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: JWT_BEARER_GRANT_TYPE,
        assertion: await grant('agent-busy'),
        resource: ISSUER,
      }).toString(),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });
});
