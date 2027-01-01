/**
 * E2E: a server given its host names in FRONTMCP_ALLOWED_HOSTS answers a request under those names and refuses any other,
 * served by a Node listener and by a fetch handler alike.
 */
import * as http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';

import { expect, TestServer } from '@frontmcp/testing';

/** A port no process listens on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** The status of an MCP `initialize` sent to the server under `host`. */
function initializeStatus(port: number, host: string): Promise<number> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
  });
  const headers = { host, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'POST', headers, agent: false }, (response) => {
      resolve(response.statusCode ?? 0);
      request.destroy();
    });
    request.on('error', reject);
    request.end(body);
  });
}

describe.each([
  ['a Node listener', 'apps/e2e/demo-e2e-secure-defaults/src/main.ts'],
  ['a fetch handler', 'apps/e2e/demo-e2e-secure-defaults/src/fetch-handler.ts'],
])('FRONTMCP_ALLOWED_HOSTS on %s', (_label, entry) => {
  let server: TestServer;

  beforeAll(async () => {
    const port = await freePort();
    server = await TestServer.start({
      command: `npx tsx ${entry}`,
      project: 'demo-e2e-secure-defaults',
      port,
      // The loopback name is there for the readiness check of the test server
      env: { FRONTMCP_ALLOWED_HOSTS: `mcp.example.com,localhost:${port},127.0.0.1:${port}` },
    });
  });

  afterAll(async () => {
    await server?.stop();
  });

  it('answers the named hosts and refuses another', async () => {
    const { port } = server.info;

    expect(await initializeStatus(port, 'mcp.example.com')).toBe(200);
    expect(await initializeStatus(port, `127.0.0.1:${port}`)).toBe(200);
    expect(await initializeStatus(port, 'www.example.com')).toBe(403);
  });
});
