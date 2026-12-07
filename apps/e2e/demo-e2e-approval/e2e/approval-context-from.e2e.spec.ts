/**
 * E2E: `ApprovalPlugin.init({ contextFrom })` maps the caller's verified token to the context its calls run in.
 * `deploy-service` pre-approves `deployment/prod-eu-blue`: a token whose `deployment` claim names it runs the tool
 * without a prompt, and any other caller is asked to approve, whatever its arguments say.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

describe('Approval contextFrom E2E', () => {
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
      command: 'npx tsx apps/e2e/demo-e2e-approval/src/main-context.ts',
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

  async function connect(sub: string, deployment?: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: deployment ? { deployment } : {} });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  it('runs the tool without a prompt when the token names the pre-approved deployment', async () => {
    const client = await connect('deployer', 'prod-eu-blue');
    const result = await client.tools.call('deploy-service', { service: 'billing' });
    expect(result).toBeSuccessful();
    await client.disconnect();
  });

  it('asks for approval in another deployment, or when only the arguments name the pre-approved one', async () => {
    const other = await connect('deployer-2', 'staging');
    const plain = await connect('deployer-3');
    const inOther = await other.tools.call('deploy-service', { service: 'billing' });
    const claimed = await plain.tools.call('deploy-service', {
      service: 'billing',
      context: { type: 'deployment', identifier: 'prod-eu-blue' },
    });

    for (const refused of [inOther, claimed]) {
      expect(refused).toBeError();
      expect(refused).toHaveTextContent('requires approval to execute');
    }
    await other.disconnect();
    await plain.disconnect();
  });
});
