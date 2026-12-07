/**
 * The default cache key holds the caller and a hash of their granted scopes, roles and permissions (BC2-047): one
 * subject signed in with narrower and broader scopes gets an entry for each.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

describe('Cache identity key E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const oauthInfo = await mockOAuth.start();
    await mockOAuth.stop();

    tokenFactory = new TestTokenFactory({ issuer: oauthInfo.issuer, audience: oauthInfo.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: oauthInfo.port });
    const finalOauthInfo = await mockOAuth.start();

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-cache/src/main.ts',
      project: 'demo-e2e-cache',
      env: { IDP_PROVIDER_URL: finalOauthInfo.baseUrl, IDP_EXPECTED_AUDIENCE: finalOauthInfo.issuer },
      startupTimeout: 60000,
      debug: false,
    });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  async function summaryAs(sub: string, scopes: string[]) {
    const token = await tokenFactory.createTestToken({ sub, scopes });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    try {
      const result = await client.tools.call('account-summary', {});
      expect(result).toBeSuccessful();
      return result.json<{ scopes: string[]; executionCount: number }>();
    } finally {
      await client.disconnect();
    }
  }

  it('gives one subject an entry for each set of granted scopes', async () => {
    const reader = await summaryAs('alice', ['reports:read']);
    const admin = await summaryAs('alice', ['reports:read', 'reports:admin']);
    const readerAgain = await summaryAs('alice', ['reports:read']);

    expect(admin.scopes).toContain('reports:admin');
    expect(admin.executionCount).toBe(reader.executionCount + 1);
    expect(readerAgain).toEqual(reader);
  });
});
