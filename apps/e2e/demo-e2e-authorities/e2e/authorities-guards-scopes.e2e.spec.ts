/**
 * E2E: two behaviors of an authorities rule a client meets over HTTP.
 *
 * - Under AND, a rule stops at the first field that refuses the caller: the `audited-export` guard does not run for
 *   a caller its `roles` refuse, and still runs for one they let through.
 * - A refused `tools/call` answers with an error result whose `_meta.requiredScopes` names the scopes
 *   `authorities.scopeMapping` maps the refusal to.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

describe('Authorities guards and required scopes E2E', () => {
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
      command: 'npx tsx apps/e2e/demo-e2e-authorities/src/main.ts',
      project: 'demo-e2e-authorities',
      env: { IDP_PROVIDER_URL: finalOauthInfo.baseUrl, IDP_EXPECTED_AUDIENCE: finalOauthInfo.issuer },
      startupTimeout: 60000,
      debug: false,
    });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  async function connectAs(sub: string, roles: string[]): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: { sub, roles } });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  async function guardRuns(client: McpTestClient): Promise<number> {
    return (await client.tools.call('audited-export-guard-runs', {})).json<{ guardRuns: number }>().guardRuns;
  }

  it('does not run the guard for a caller the roles refuse, and names the scopes that would grant the call', async () => {
    const viewer = await connectAs('viewer', []);
    try {
      const before = await guardRuns(viewer);
      const refused = await viewer.tools.call('audited-export', {});

      expect(refused).toBeError();
      expect(refused.raw._meta).toMatchObject({ code: 'AUTHORITY_DENIED', requiredScopes: ['admin:all'] });
      expect(await guardRuns(viewer)).toBe(before);
    } finally {
      await viewer.disconnect();
    }
  });

  it('runs the guard for a caller the roles let through', async () => {
    const admin = await connectAs('admin-user', ['admin']);
    try {
      const before = await guardRuns(admin);
      const result = await admin.tools.call('audited-export', {});

      expect(result).toBeSuccessful();
      expect(await guardRuns(admin)).toBeGreaterThan(before);
    } finally {
      await admin.disconnect();
    }
  });

  it('answers a refusal scopeMapping maps nothing for as an unknown tool: the caller cannot act on it (#1704)', async () => {
    const viewer = await connectAs('viewer', []);
    try {
      const refused = await viewer.tools.call('permissions-required', {});

      expect(refused).toBeError(-32602);
      expect(refused).toBeError('TOOL_NOT_FOUND');
      expect(refused.error?.data).not.toHaveProperty('requiredScopes');
    } finally {
      await viewer.disconnect();
    }
  });
});
