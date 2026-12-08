/**
 * E2E: an ApprovalPlugin on the server and one on the app, each mapping the caller's token to its own context (`org`
 * for the server, `tenant` for the app). `release` is pre-approved in org `acme`; a denial the app's store holds in
 * the caller's tenant, or for its whole session, still refuses it.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

describe('Approval gates with their own contexts E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const oauth = await mockOAuth.start();

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-approval/src/main-gate-contexts.ts',
      project: 'demo-e2e-approval',
      env: { IDP_PROVIDER_URL: oauth.baseUrl, IDP_EXPECTED_AUDIENCE: oauth.issuer },
      startupTimeout: 30000,
      debug: false,
    });
  }, 60000);

  afterAll(async () => {
    await server?.stop();
    await mockOAuth?.stop();
  });

  async function connect(sub: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: { org: 'acme', tenant: 't1' } });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  it('runs the tool in the pre-approved org when no store holds a denial', async () => {
    const client = await connect('releaser-1');

    expect(await client.tools.call('release', { build: 'b1' })).toBeSuccessful();
    await client.disconnect();
  });

  it("refuses the tool when the app's store denies it in the caller's tenant", async () => {
    const client = await connect('releaser-2');
    expect(await client.tools.call('deny-release', { tenant: 't1' })).toBeSuccessful();

    const refused = await client.tools.call('release', { build: 'b2' });

    expect(refused).toBeError();
    expect(refused).toHaveTextContent('execution denied');
    await client.disconnect();
  });

  it("refuses the tool when the app's store denies it for the caller's session", async () => {
    const client = await connect('releaser-3');
    expect(await client.tools.call('deny-release', {})).toBeSuccessful();

    const refused = await client.tools.call('release', { build: 'b3' });

    expect(refused).toBeError();
    expect(refused).toHaveTextContent('execution denied');
    await client.disconnect();
  });
});
