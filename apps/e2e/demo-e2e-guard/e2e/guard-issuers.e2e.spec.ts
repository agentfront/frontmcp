// A per-user rate limit on a server that accepts a second issuer: the same `sub` at each issuer is counted apart.
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://auth.guard-e2e.test';
const PARTNER_ISSUER = 'https://partner.guard-e2e.test';
const SERVER = 'npx tsx apps/e2e/demo-e2e-guard/src/main-issuers.ts';
const LIMIT = 2;

describe('Guard userId partitions with two issuers E2E', () => {
  let server: TestServer;
  let signIn: (issuer: string, subject: string) => Promise<string>;

  /** The results of `count` calls of the per-user tool, each in a session of its own, signed in with `token`. */
  async function callTimes(token: string, count: number) {
    const results = [];
    for (let call = 0; call < count; call++) {
      const client = await McpTestClient.create({ baseUrl: server.info.baseUrl, auth: { token } }).buildAndConnect();
      try {
        results.push(await client.tools.call('per-user-limited', { message: `call-${call}` }));
      } finally {
        await client.disconnect();
      }
    }
    return results;
  }

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    signIn = (issuer, subject) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(issuer)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('30m')
        .sign(privateKey);
    server = await TestServer.start({
      command: SERVER,
      project: 'demo-e2e-guard',
      env: {
        GUARD_E2E_ISSUER: ISSUER,
        GUARD_E2E_PARTNER_ISSUER: PARTNER_ISSUER,
        GUARD_E2E_JWKS: JSON.stringify({ keys: [jwk] }),
      },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it("counts a user's sessions in one partition", async () => {
    const [first, second, third] = await callTimes(await signIn(ISSUER, 'user-1'), LIMIT + 1);

    expect(first).toBeSuccessful();
    expect(second).toBeSuccessful();
    expect(third).toBeError();
  });

  it('counts the same sub of the other issuer in a partition of its own', async () => {
    const [first, second, third] = await callTimes(await signIn(PARTNER_ISSUER, 'user-1'), LIMIT + 1);

    expect(first).toBeSuccessful();
    expect(second).toBeSuccessful();
    expect(third).toBeError();
  });
});
