/**
 * E2E: the connected-service recipes and identity provider presets of the docs (#1641). The five recipes run in one
 * server: each tool, called by a signed-in user who has not connected the service, is gated with
 * TOOL_CREDENTIALS_REQUIRED naming its provider (a connect link for the token recipes). Each identity provider
 * preset is a valid auth option in both modes.
 */
import { authOptionsSchema } from '@frontmcp/auth/schemas';
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

import { identityProviderPresets } from '../src/recipes/identity-providers';

const RECIPE_TOOLS: Array<[tool: string, provider: string, args: Record<string, unknown>, connectPage: boolean]> = [
  ['github_list_issues', 'github', { owner: 'agentfront', repo: 'frontmcp' }, true],
  ['slack_post_message', 'slack', { channel: 'C123', text: 'hello' }, true],
  ['notion_search', 'notion', { query: 'roadmap' }, true],
  ['google_calendar_upcoming', 'google', { max: 3 }, false],
  ['salesforce_find_accounts', 'salesforce', { name: 'Acme' }, false],
];

describe('Connected-service recipes E2E', () => {
  let idp: MockOAuthServer;
  let tokens: TestTokenFactory;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    const probe = new MockOAuthServer(new TestTokenFactory({ issuer: 'http://localhost', audience: 'probe' }));
    const { port, issuer } = await probe.start();
    await probe.stop();
    tokens = new TestTokenFactory({ issuer, audience: issuer });
    idp = new MockOAuthServer(tokens, { port });
    const { baseUrl } = await idp.start();
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-recipes/src/main.ts',
      project: 'demo-e2e-recipes',
      env: {
        IDP_PROVIDER_URL: baseUrl,
        IDP_EXPECTED_AUDIENCE: issuer,
        VAULT_SECRET: 'recipes-e2e-vault-secret-0123456789abcdef',
      },
      startupTimeout: 60_000,
    });
    const token = await tokens.createTestToken({ sub: 'ada', claims: { sub: 'ada' } });
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await idp?.stop();
  });

  it('serves the five recipe tools', async () => {
    const names = (await client.tools.list()).map((tool) => tool.name);

    expect(names.sort()).toEqual(RECIPE_TOOLS.map(([tool]) => tool).sort());
  });

  it.each(RECIPE_TOOLS)('gates %s until the user connects %s', async (tool, provider, args, connectPage) => {
    const result = await client.tools.call(tool, args);

    expect(result).toBeError('TOOL_CREDENTIALS_REQUIRED');
    expect(result.raw._meta).toMatchObject({ providers: [provider] });
    if (connectPage) expect(String(result.raw._meta?.['authUrl'])).toContain('/oauth/connect?token=');
  });

  it.each(Object.entries(identityProviderPresets))(
    'accepts the %s presets in transparent and remote mode',
    (_name, preset) => {
      expect(authOptionsSchema.safeParse(preset.transparent).success).toBe(true);
      expect(authOptionsSchema.safeParse(preset.remote).success).toBe(true);
    },
  );
});
