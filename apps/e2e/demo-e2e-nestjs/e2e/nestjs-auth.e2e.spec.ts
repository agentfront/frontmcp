/**
 * FrontMCP's auth inside a Nest application: the 401 challenge, the protected resource metadata and a verified token,
 * against a mock identity provider.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const SERVER_COMMAND =
  'npx tsx --tsconfig apps/e2e/demo-e2e-nestjs/tsconfig.tsx.json apps/e2e/demo-e2e-nestjs/src/main.ts';

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'nest-e2e', version: '1.0.0' } },
});

describe('FrontMCP auth inside a Nest application', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;

  beforeAll(async () => {
    // The issuer names the mock's port, which is known once it has started
    const portProbe = new MockOAuthServer(new TestTokenFactory({ issuer: 'http://localhost' }), { debug: false });
    const { issuer, port } = await portProbe.start();
    await portProbe.stop();
    tokenFactory = new TestTokenFactory({ issuer, audience: issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port });
    const oauthInfo = await mockOAuth.start();

    server = await TestServer.start({
      command: SERVER_COMMAND,
      project: 'demo-e2e-nestjs',
      env: { IDP_PROVIDER_URL: oauthInfo.baseUrl, IDP_EXPECTED_AUDIENCE: oauthInfo.issuer },
      startupTimeout: 30000,
    });
  }, 60000);

  afterAll(async () => {
    await server?.stop();
    await mockOAuth?.stop();
  });

  it('challenges a request without a token, naming the protected resource metadata', async () => {
    const response = await fetch(`${server.info.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: INITIALIZE,
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp');
  });

  it('serves the protected resource metadata through Nest', async () => {
    const response = await fetch(`${server.info.baseUrl}/.well-known/oauth-protected-resource/mcp`);

    expect(response.status).toBe(200);
    expect((await response.json()).resource).toBe(`${server.info.baseUrl}/mcp`);
  });

  it('calls a tool with a token the identity provider signed', async () => {
    const token = await tokenFactory.createTestToken({ sub: 'user-123', scopes: ['read'] });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      entryPath: '/mcp',
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();

    try {
      const result = await client.tools.call('greet', { name: 'Linus' });

      expect(result).toHaveTextContent('Hello, Linus, from a Nest provider');
    } finally {
      await client.disconnect();
    }
  });
});
