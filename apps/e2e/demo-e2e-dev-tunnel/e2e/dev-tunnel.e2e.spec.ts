/**
 * E2E: `frontmcp dev --tunnel` (#1575). A tunnel forwards public requests to the dev server with the public host in
 * `Host`, as ngrok does. Started with the environment the CLI gives it behind a tunnel, the server accepts those
 * requests and reports the public URL; without it, its Host check refuses them.
 */
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { tunnelEnv } from '../../../../libs/cli/src/commands/dev/tunnel/tunnel';

const PUBLIC_URL = 'https://calm-otter.example.test';

/** A stand-in for the tunnel: forwards to `port` with the public host in `Host`. */
async function startTunnel(port: number): Promise<{ url: string; close: () => Promise<void> }> {
  const proxy: Server = createServer((incoming, outgoing) => {
    const forwarded = request(
      {
        host: '127.0.0.1',
        port,
        path: incoming.url,
        method: incoming.method,
        headers: { ...incoming.headers, host: new URL(PUBLIC_URL).host },
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    incoming.pipe(forwarded);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port: proxyPort } = proxy.address() as AddressInfo;
  return { url: `http://127.0.0.1:${proxyPort}`, close: () => new Promise((resolve) => proxy.close(() => resolve())) };
}

describe('frontmcp dev --tunnel E2E', () => {
  const servers: TestServer[] = [];
  const tunnels: Array<{ close: () => Promise<void> }> = [];

  afterAll(async () => {
    await Promise.all(tunnels.map((tunnel) => tunnel.close()));
    await Promise.all(servers.map((server) => server.stop()));
  });

  async function serve(withTunnelEnv: boolean) {
    const port = 50830 + servers.length;
    const env = withTunnelEnv ? tunnelEnv(PUBLIC_URL, port, {}) : {};
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-dev-tunnel/src/main.ts',
      port,
      env: env as Record<string, string>,
      startupTimeout: 60_000,
    });
    servers.push(server);
    const tunnel = await startTunnel(port);
    tunnels.push(tunnel);
    return { server, tunnel };
  }

  it('serves MCP through the tunnel and reports the public URL', async () => {
    const { tunnel } = await serve(true);
    const client = await McpTestClient.create({
      baseUrl: `${tunnel.url}/`,
      transport: 'streamable-http',
    }).buildAndConnect();
    try {
      const result = await client.tools.call('public_url', {});

      expect(result).toBeSuccessful();
      expect(result.json<{ serverUrl: string }>().serverUrl).toBe(PUBLIC_URL);
    } finally {
      await client.disconnect();
    }
  });

  it("refuses the tunnel's requests when the server was not started for it", async () => {
    const { tunnel } = await serve(false);

    const response = await fetch(`${tunnel.url}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } },
      }),
    });

    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
