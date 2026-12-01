/**
 * app.close() shuts the FrontMCP server down with the Nest application, and leaves nothing open.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const SERVER_COMMAND =
  'npx tsx --tsconfig apps/e2e/demo-e2e-nestjs/tsconfig.tsx.json apps/e2e/demo-e2e-nestjs/src/main.ts';

async function waitForLog(server: TestServer, line: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!server.getLogs().join('').includes(line)) {
    if (Date.now() > deadline) throw new Error(`No "${line}" in the server logs:\n${server.getLogs().join('')}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('FrontMCP inside a Nest application, on app.close()', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({ command: SERVER_COMMAND, project: 'demo-e2e-nestjs', startupTimeout: 30000 });
  }, 60000);

  afterAll(async () => {
    await server?.stop();
  });

  it('runs the FrontMCP shutdown hooks, and the process ends with nothing left open', async () => {
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      entryPath: '/mcp',
      transport: 'streamable-http',
      publicMode: true,
    }).buildAndConnect();
    expect(await client.tools.call('greet', { name: 'Ada' })).toBeSuccessful();
    await client.disconnect();

    // main.ts answers SIGTERM with app.close() alone
    process.kill(server.info.pid as number, 'SIGTERM');

    await waitForLog(server, '[demo-e2e-nestjs] closed with nothing left open');
    expect(server.getLogs().join('')).toContain('[demo-e2e-nestjs] FrontMCP onShutdown ran');
  });
});
