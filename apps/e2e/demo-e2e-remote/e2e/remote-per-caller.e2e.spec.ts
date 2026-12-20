/**
 * Remote apps with `remoteAuth` mode `mapped` over the session transports: the gateway opens one upstream session per
 * caller, keeps `maxSessions` of them, and sends no call without the caller's credential.
 */
import { expect, test, TestServer } from '@frontmcp/testing';

let localMcpServer: TestServer | null = null;
const gatewayEnv: Record<string, string> = { LOCAL_MCP_PORT: '50213' };

beforeAll(async () => {
  localMcpServer = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-remote/src/local-mcp-server/main.ts',
    project: 'demo-e2e-remote',
    port: 0,
    startupTimeout: 60000,
    healthCheckPath: '/',
  });
  gatewayEnv['LOCAL_MCP_PORT'] = String(localMcpServer.info.port);
}, 120000);

afterAll(async () => {
  await localMcpServer?.stop();
  localMcpServer = null;
}, 30000);

/** The digest of the upstream session a call reached. */
async function upstreamSession(client: { tools: { call(name: string, args: object): Promise<unknown> } }) {
  const result = (await client.tools.call('mapped.connection-info', {})) as {
    json<T>(): T;
  };
  return result.json<{ session: boolean; sessionDigest?: string }>().sessionDigest;
}

test.describe('remote apps keep one upstream session per caller', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-per-caller.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env: gatewayEnv,
  });

  test('two callers reach two upstream sessions, and each keeps its own', async ({ mcp, server }) => {
    const other = await server.createClient();

    const first = await upstreamSession(mcp);
    const second = await upstreamSession(other);

    expect(first).toEqual(expect.any(String));
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    expect(await upstreamSession(mcp)).toBe(first);
    expect(await upstreamSession(other)).toBe(second);
  });

  test('concurrent first calls of one caller share one upstream session', async ({ server }) => {
    const caller = await server.createClient();

    const sessions = await Promise.all([1, 2, 3, 4].map(() => upstreamSession(caller)));

    expect(sessions[0]).toEqual(expect.any(String));
    expect(new Set(sessions).size).toBe(1);
  });

  test('closes the least recently used session past maxSessions', async ({ mcp, server }) => {
    const second = await server.createClient();
    const third = await server.createClient();

    const evicted = await upstreamSession(mcp);
    await upstreamSession(second);
    await upstreamSession(third);

    const reopened = await upstreamSession(mcp);
    expect(reopened).toEqual(expect.any(String));
    expect(reopened).not.toBe(evicted);
  });

  test('a session with a call in flight stays open while other callers arrive past maxSessions', async ({ server }) => {
    const busy = await server.createClient();
    const second = await server.createClient();
    const third = await server.createClient();

    const slowCall = busy.tools.call('mapped.slow-operation', { delayMs: 1500 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await upstreamSession(second);
    await upstreamSession(third);

    const result = await slowCall;
    expect(result).toBeSuccessful();
    expect(result.json<{ completed: boolean }>().completed).toBe(true);
  });

  test('a call whose mapper gives the caller no credentials fails', async ({ mcp }) => {
    const result = await mcp.tools.call('unmapped.connection-info', {});

    expect(result).toBeError();
  });
});
