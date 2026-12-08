import { McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

export interface SecuritySuite {
  server: TestServer;
  tokens: TestTokenFactory;
  /** A client signed in as `sub`, with `token` or a new valid token. */
  connect(sub: string, token?: string): Promise<McpTestClient>;
  /** A raw POST to the MCP endpoint with `token`, for tokens the server must refuse. */
  initializeWith(token: string): Promise<Response>;
  stop(): Promise<void>;
}

/**
 * Starts the test identity provider and the security server. `SECURITY_SERVER_ENTRY` points the suite at another
 * server file (the default is e2e/security/security-server.ts).
 */
export async function startSecuritySuite(): Promise<SecuritySuite> {
  const probe = new MockOAuthServer(new TestTokenFactory({ issuer: 'http://localhost', audience: 'probe' }));
  const { port, issuer } = await probe.start();
  await probe.stop();
  const tokens = new TestTokenFactory({ issuer, audience: issuer });
  const idp = new MockOAuthServer(tokens, { port });
  const { baseUrl } = await idp.start();

  const entry = process.env['SECURITY_SERVER_ENTRY'] ?? 'e2e/security/security-server.ts';
  let server: TestServer;
  try {
    server = await TestServer.start({
      command: `npx tsx ${entry}`,
      env: { IDP_PROVIDER_URL: baseUrl, IDP_EXPECTED_AUDIENCE: issuer },
      startupTimeout: 60_000,
    });
  } catch (error) {
    await idp.stop();
    throw error;
  }

  return {
    server,
    tokens,
    async connect(sub, token) {
      return McpTestClient.create({
        baseUrl: server.info.baseUrl,
        transport: 'streamable-http',
        auth: { token: token ?? (await tokens.createTestToken({ sub, claims: { sub } })) },
      }).buildAndConnect();
    },
    initializeWith(token) {
      return fetch(`${server.info.baseUrl}/`, {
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
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'security-suite', version: '0' },
          },
        }),
      });
    },
    async stop() {
      try {
        await server.stop();
      } finally {
        await idp.stop();
      }
    },
  };
}
