/**
 * E2E: a `tools/call`, `resources/read` or `prompts/get` the caller's authorities refuse answers `AUTHORITY_DENIED`
 * naming the entry only, on a production server and outside production alike (#1751): no policy, expected roles or
 * conditions, and the scopes that grant it only when `authorities.scopeMapping` names some.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const POLICY_DETAILS = /deniedBy|denial|superadmin|claims\.tenantId|fromInput|roles\.any|not satisfied/;

async function startServer(nodeEnv: 'production' | 'development'): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-authorities/src/main.ts',
    project: 'demo-e2e-authorities',
    env: {
      AUTH_MODE: 'public',
      NODE_ENV: nodeEnv,
      MCP_SESSION_SECRET: 'authorities-refusals-e2e-session-secret-0123456789',
    },
    startupTimeout: 60000,
  });
}

describe('Authorities refusals on a production server E2E', () => {
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    server = await startServer('production');
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
    }).buildAndConnect();
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
  });

  it('answers a refused tools/call with the entry and the scopes that grant it only', async () => {
    const result = await client.tools.call('admin-only', {});

    expect(result).toBeError('AUTHORITY_DENIED');
    expect(result.text()).toBe('Access denied to Tool "authorities.admin-only"');
    expect(Object.keys(result.raw._meta ?? {}).sort()).toEqual(['code', 'errorId', 'requiredScopes', 'timestamp']);
    expect(result.raw._meta).toMatchObject({ requiredScopes: ['admin:all'] });
    expect(JSON.stringify(result.raw)).not.toMatch(POLICY_DETAILS);
  });

  it('answers a refused resources/read with -32003 and no denial data', async () => {
    const response = await client.raw.request({
      jsonrpc: '2.0',
      id: 'read-admin-config',
      method: 'resources/read',
      params: { uri: 'config://admin-settings' },
    });

    expect(response.error?.code).toBe(-32003);
    expect(response.error?.message).toMatch(/Access denied to Resource "authorities\.admin-config"$/);
    expect(JSON.stringify(response)).not.toMatch(POLICY_DETAILS);
    expect(JSON.stringify(response)).not.toContain('admin-only-value');
  });

  it('answers a refused prompts/get with -32003 and no denial data', async () => {
    const response = await client.raw.request({
      jsonrpc: '2.0',
      id: 'get-admin-briefing',
      method: 'prompts/get',
      params: { name: 'admin-briefing', arguments: {} },
    });

    expect(response.error?.code).toBe(-32003);
    expect((response.error?.data as { code?: string } | undefined)?.code).toBe('AUTHORITY_DENIED');
    expect(JSON.stringify(response)).not.toMatch(POLICY_DETAILS);
  });
});

describe('Authorities refusals outside production E2E', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('development');
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('names the entry only there too: the server log says why', async () => {
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
    }).buildAndConnect();
    try {
      const result = await client.tools.call('admin-only', {});

      expect(result).toBeError('AUTHORITY_DENIED');
      expect(result.raw._meta).not.toHaveProperty('deniedBy');
      expect(result.raw._meta).not.toHaveProperty('stack');
      expect(result.text()).toBe('Access denied to Tool "authorities.admin-only"');
      expect(JSON.stringify(result.raw)).not.toMatch(POLICY_DETAILS);

      const prompt = await client.raw.request({
        jsonrpc: '2.0',
        id: 'get-admin-briefing-dev',
        method: 'prompts/get',
        params: { name: 'admin-briefing', arguments: {} },
      });
      expect(prompt.error?.code).toBe(-32003);
      expect(prompt.error?.data).not.toHaveProperty('stack');
      expect(JSON.stringify(prompt)).not.toMatch(POLICY_DETAILS);
    } finally {
      await client.disconnect();
    }
  });
});
