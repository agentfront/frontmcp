/**
 * E2E: with `auth.tenant`, a verified token whose tenant claim resolves to nothing is refused with 401 by default and
 * with the 1.15 `tenantRequired: true`, and a token with a tenant is served. `tenantRequired: false` serves it.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

describe('auth.tenantRequired E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  const servers: TestServer[] = [];

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const oauthInfo = await mockOAuth.start();
    await mockOAuth.stop();

    tokenFactory = new TestTokenFactory({ issuer: oauthInfo.issuer, audience: oauthInfo.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: oauthInfo.port });
    await mockOAuth.start();
  }, 90000);

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.stop()));
    if (mockOAuth) await mockOAuth.stop();
  });

  async function startServer(tenantRequired: '1' | 'default' | '0'): Promise<TestServer> {
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-authorities/src/main.ts',
      project: 'demo-e2e-authorities',
      env: {
        IDP_PROVIDER_URL: mockOAuth.info.baseUrl,
        IDP_EXPECTED_AUDIENCE: mockOAuth.info.issuer,
        TENANT_REQUIRED: tenantRequired,
      },
      startupTimeout: 60000,
      debug: false,
    });
    servers.push(server);
    return server;
  }

  async function initializeStatus(server: TestServer, claims: Record<string, unknown>): Promise<number> {
    const token = await tokenFactory.createTestToken({ sub: 'ada', claims: { sub: 'ada', ...claims } });
    const response = await fetch(`${server.info.baseUrl}/`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
      }),
    });
    await response.body?.cancel();
    return response.status;
  }

  describe.each<['1' | 'default']>([['1'], ['default']])('with TENANT_REQUIRED=%s', (mode) => {
    let server: TestServer;

    beforeAll(async () => {
      server = await startServer(mode);
    }, 90000);

    it('refuses a token without a tenant, or with one that is not a string or number', async () => {
      expect(await initializeStatus(server, {})).toBe(401);
      expect(await initializeStatus(server, { tenantId: '' })).toBe(401);
      expect(await initializeStatus(server, { tenantId: ['acme'] })).toBe(401);
    });

    it('serves a token with a tenant', async () => {
      const token = await tokenFactory.createTestToken({ sub: 'ada', claims: { sub: 'ada', tenantId: 'acme' } });
      const client = await McpTestClient.create({
        baseUrl: server.info.baseUrl,
        transport: 'streamable-http',
        auth: { token },
      }).buildAndConnect();
      try {
        expect(client.isConnected()).toBe(true);
      } finally {
        await client.disconnect();
      }
    });
  });

  it('serves a token without a tenant with tenantRequired: false', async () => {
    const server = await startServer('0');

    expect(await initializeStatus(server, {})).toBe(200);
  }, 90000);
});
