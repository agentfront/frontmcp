/**
 * A gateway whose remote app has `remoteAuth: { mode: 'wag' }`: it presents a Workload Authorization Grant from its
 * assertion callback at the remote's authorization server, and calls the remote with the token it gets back.
 *
 * The remote is a mock that publishes the metadata, redeems grants and checks tokens the way a FrontMCP server
 * accepting WAGs does, in front of the local MCP server.
 */
import { expect, test, TestServer } from '@frontmcp/testing';

let localMcpServer: TestServer | null = null;
let bearerRemote: TestServer | null = null;
let dpopRemote: TestServer | null = null;
const bearerGatewayEnv: Record<string, string> = {};
const dpopGatewayEnv: Record<string, string> = { WAG_GATEWAY_DPOP: '1' };

async function statsOf(remote: TestServer | null): Promise<{
  tokenRequests: number;
  refusedGrants: number;
  mcpSchemes: Record<string, number>;
}> {
  const response = await fetch(`${remote?.info.baseUrl}/stats`);
  return response.json();
}

function startRemote(env: Record<string, string>): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-remote/src/mock-wag-server/main.ts',
    project: 'demo-e2e-remote',
    port: 0,
    startupTimeout: 60000,
    healthCheckPath: '/health',
    env,
  });
}

beforeAll(async () => {
  localMcpServer = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-remote/src/local-mcp-server/main.ts',
    project: 'demo-e2e-remote',
    port: 0,
    startupTimeout: 60000,
    healthCheckPath: '/',
  });
  const localMcpPort = String(localMcpServer.info.port);
  bearerRemote = await startRemote({ LOCAL_MCP_PORT: localMcpPort });
  dpopRemote = await startRemote({ LOCAL_MCP_PORT: localMcpPort, WAG_DPOP_REQUIRED: '1' });
  bearerGatewayEnv['WAG_REMOTE_PORT'] = String(bearerRemote.info.port);
  dpopGatewayEnv['WAG_REMOTE_PORT'] = String(dpopRemote.info.port);
}, 180000);

afterAll(async () => {
  await Promise.all([localMcpServer?.stop(), bearerRemote?.stop(), dpopRemote?.stop()]);
  localMcpServer = null;
  bearerRemote = null;
  dpopRemote = null;
}, 30000);

test.describe('remoteAuth wag: a gateway calls a remote that accepts workload grants', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-wag.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env: bearerGatewayEnv,
  });

  test('lists and calls the remote tools with a Bearer token from one grant', async ({ mcp }) => {
    const tools = (await mcp.tools.list()).map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(['wag.echo']));

    const result = await mcp.tools.call('wag.echo', { message: 'over a workload grant' });
    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('over a workload grant');

    const stats = await statsOf(bearerRemote);
    expect(stats.tokenRequests).toBe(1);
    expect(stats.refusedGrants).toBe(0);
    expect(stats.mcpSchemes['Bearer']).toBeGreaterThan(0);
    expect(stats.mcpSchemes['DPoP']).toBeUndefined();
  });
});

test.describe('remoteAuth wag: a gateway with a DPoP key calls a remote that requires DPoP', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-wag.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env: dpopGatewayEnv,
  });

  test('calls succeed with the DPoP scheme and never with Bearer', async ({ mcp }) => {
    const result = await mcp.tools.call('wag.echo', { message: 'over a bound token' });
    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('over a bound token');

    const stats = await statsOf(dpopRemote);
    expect(stats.tokenRequests).toBe(1);
    expect(stats.mcpSchemes['DPoP']).toBeGreaterThan(0);
    expect(stats.mcpSchemes['Bearer']).toBeUndefined();
  });
});
