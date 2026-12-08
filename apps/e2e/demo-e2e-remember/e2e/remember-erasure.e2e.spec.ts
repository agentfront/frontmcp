/**
 * E2E: RememberEraser.eraseOwner() for signed-in users, whose memory is keyed by the token's issuer and the caller's
 * tenant (`auth.tenant: 'org'`) as well as the user id.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

describe('Remember erasure by issuer and tenant E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let issuer: string;
  let server: TestServer;
  const clients: McpTestClient[] = [];

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const oauthInfo = await mockOAuth.start();
    await mockOAuth.stop();

    tokenFactory = new TestTokenFactory({ issuer: oauthInfo.issuer, audience: oauthInfo.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: oauthInfo.port });
    const finalOauthInfo = await mockOAuth.start();
    issuer = finalOauthInfo.issuer;

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-remember/src/main.erasure.ts',
      project: 'demo-e2e-remember',
      env: { IDP_PROVIDER_URL: finalOauthInfo.baseUrl, IDP_EXPECTED_AUDIENCE: finalOauthInfo.issuer },
      startupTimeout: 60000,
      debug: false,
    });
  }, 90000);

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.disconnect()));
  });

  afterAll(async () => {
    if (server) await server.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  async function signIn(sub: string, org: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: { org } });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    clients.push(client);
    return client;
  }

  async function storeBoth(client: McpTestClient) {
    expect(await client.tools.call('remember-value', { key: 'theme', value: 'dark', scope: 'user' })).toBeSuccessful();
    expect(await client.tools.call('remember-value', { key: 'draft', value: 'v1' })).toBeSuccessful();
  }

  async function found(client: McpTestClient, key: string, scope: 'session' | 'user') {
    return (await client.tools.call('recall-value', { key, scope })).json<{ found: boolean }>().found;
  }

  async function erasedBy(client: McpTestClient, tool: string, input: Record<string, unknown>) {
    const result = await client.tools.call(tool, input);
    expect(result).toBeSuccessful();
    return result.json<{ erased: number }>().erased;
  }

  it("erases a user by user id, issuer and tenant, and not the same subject's memory in another tenant", async () => {
    const acme = await signIn('erase-alice', 'acme');
    const globex = await signIn('erase-alice', 'globex');
    const operator = await signIn('operator', 'acme');
    await storeBoth(acme);
    await storeBoth(globex);

    expect(await erasedBy(operator, 'admin-erase-user', { userId: 'erase-alice' })).toBe(0);
    expect(await erasedBy(operator, 'admin-erase-user', { userId: 'erase-alice', issuer, tenant: 'acme' })).toBe(2);

    expect(await found(acme, 'theme', 'user')).toBe(false);
    expect(await found(acme, 'draft', 'session')).toBe(false);
    expect(await found(globex, 'theme', 'user')).toBe(true);
    expect(await found(globex, 'draft', 'session')).toBe(true);
  });

  it("erases the caller's own memory by its auth info, keyed as the accessor keyed it", async () => {
    const bob = await signIn('erase-bob', 'acme');
    const carol = await signIn('erase-carol', 'acme');
    await storeBoth(bob);
    await storeBoth(carol);

    expect(await erasedBy(bob, 'delete-my-account', {})).toBe(2);

    expect(await found(bob, 'theme', 'user')).toBe(false);
    expect(await found(bob, 'draft', 'session')).toBe(false);
    expect(await found(carol, 'theme', 'user')).toBe(true);
  });
});
