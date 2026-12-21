/**
 * E2E: when a tool of an `@Agent` is refused by its `authorities`, the agent's model reads the refusal a direct
 * `tools/call` caller reads (the entry only), and the server log keeps the rule that refused it.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const RULE_DETAILS = /deniedBy|denial|profile|roles|admin|superadmin|not satisfied/;

describe("An agent's model reading a refused tool call E2E", () => {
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
      env: { IDP_PROVIDER_URL: finalOauthInfo.baseUrl, IDP_EXPECTED_AUDIENCE: finalOauthInfo.issuer },
      startupTimeout: 30000,
      debug: false,
    });
  }, 60000);

  afterAll(async () => {
    if (server) await server.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  async function connectWithRoles(sub: string, roles: string[]): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: { sub, roles } });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  it('gives the model the entry the rule refused only', async () => {
    server.clearLogs();
    const client = await connectWithRoles('agent-user', ['agent']);
    const result = await client.tools.call('invoke_triage', {});
    await client.disconnect();

    expect(result).toBeSuccessful();
    expect(JSON.parse(result.text() ?? '{}')).toEqual({
      response: 'High. Contract: {"error":"Access denied to Tool \\"agent:triage.customer_contract\\""}',
    });
    expect(JSON.stringify(result.raw)).not.toMatch(RULE_DETAILS);
    expect(server.getLogs().join('\n')).toMatch(/Access denied to Tool "agent:triage\.customer_contract": .*admin/);
  });

  it('gives the model the tool result for a caller the rule admits', async () => {
    const client = await connectWithRoles('admin-user', ['admin']);
    const result = await client.tools.call('invoke_triage', {});
    await client.disconnect();

    expect(result).toBeSuccessful();
    expect(JSON.parse(result.text() ?? '{}')).toEqual({
      response: 'High. Contract: {"plan":"enterprise","renewal":"2027-01-01"}',
    });
  });
});
