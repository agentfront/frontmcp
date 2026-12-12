/**
 * E2E: `fetch.egress.strict` (#1843). Behind a proxy (`NODE_USE_ENV_PROXY` and `HTTP_PROXY` naming a local forward
 * proxy) `this.fetch()` cannot pin its connection to the addresses it checked: strict refuses the request with
 * EGRESS_DENIED before anything reaches the proxy, and without strict the request goes through the proxy as before.
 * Without a proxy, strict reaches the same upstream over a pinned connection.
 *
 * `localhost` with `allowPrivate` is allowed by name alone; the `deny` address entry makes it go through DNS, which is
 * the step a proxy cannot pin.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const SERVER = 'npx tsx apps/e2e/demo-e2e-secure-defaults/src/main.ts';
const EGRESS = { NODE_ENV: 'development', EGRESS_ALLOW_PRIVATE: 'true', EGRESS_DENY: '192.0.2.1' };

let upstream: Server;
let proxy: Server;
let upstreamPort = 0;
let proxyPort = 0;
let proxied: string[] = [];
let upstreamRequests = 0;

async function listen(server: Server, host: string): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  upstream = createServer((_request, response) => {
    upstreamRequests += 1;
    response.end('internal answer');
  });
  // A forward proxy: Node's env proxy tunnels each request with CONNECT, and the proxy opens the connection itself
  proxy = createServer((_request, response) => response.writeHead(405).end());
  proxy.on('connect', (request: IncomingMessage, client: Duplex, head: Buffer) => {
    proxied.push(request.url ?? '');
    const target = connect(Number((request.url ?? '').split(':').pop()), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      target.write(head);
      target.pipe(client);
      client.pipe(target);
    });
    target.on('error', () => client.destroy());
  });
  // Both stacks: localhost may resolve to ::1 first
  upstreamPort = await listen(upstream, '::');
  proxyPort = await listen(proxy, '127.0.0.1');
});

afterAll(async () => {
  await new Promise((resolve) => upstream.close(resolve));
  await new Promise((resolve) => proxy.close(resolve));
});

beforeEach(() => {
  proxied = [];
  upstreamRequests = 0;
});

async function startServer(env: Record<string, string>): Promise<{ server: TestServer; mcp: McpTestClient }> {
  const server = await TestServer.start({
    command: SERVER,
    project: 'demo-e2e-secure-defaults',
    env: { ...EGRESS, ...env },
    startupTimeout: 60_000,
  });
  const mcp = await McpTestClient.create({
    baseUrl: server.info.baseUrl,
    transport: 'streamable-http',
  }).buildAndConnect();
  return { server, mcp };
}

const behindProxy = () => ({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '' });

async function fetchThroughTool(mcp: McpTestClient) {
  const result = await mcp.tools.call('fetch_url', { url: `http://localhost:${upstreamPort}/` });
  return { result, code: (result.raw._meta as { code?: unknown } | undefined)?.code };
}

describe('fetch.egress.strict', () => {
  it('refuses behind a proxy with EGRESS_DENIED, and nothing reaches the proxy', async () => {
    const { server, mcp } = await startServer({ ...behindProxy(), EGRESS_STRICT: 'true' });
    try {
      const { result, code } = await fetchThroughTool(mcp);

      expect(result.isError).toBe(true);
      expect(code).toBe('EGRESS_DENIED');
      expect(proxied).toEqual([]);
      expect(upstreamRequests).toBe(0);
    } finally {
      await mcp.disconnect();
      await server.stop();
    }
  }, 120_000);

  it('without strict, sends the request through the proxy as before', async () => {
    const { server, mcp } = await startServer(behindProxy());
    try {
      const { result } = await fetchThroughTool(mcp);

      expect(result).toBeSuccessful();
      expect(result.json()).toEqual({ status: 200, body: 'internal answer' });
      expect(proxied).toEqual([`localhost:${upstreamPort}`]);
    } finally {
      await mcp.disconnect();
      await server.stop();
    }
  }, 120_000);

  it('without a proxy, reaches the upstream over a pinned connection', async () => {
    const { server, mcp } = await startServer({ EGRESS_STRICT: 'true' });
    try {
      const { result } = await fetchThroughTool(mcp);

      expect(result).toBeSuccessful();
      expect(result.json()).toEqual({ status: 200, body: 'internal answer' });
      expect(proxied).toEqual([]);
    } finally {
      await mcp.disconnect();
      await server.stop();
    }
  }, 120_000);

  it("still pins with undici 8 loaded before the server, whose Agent it installs for Node's fetch", async () => {
    const { server, mcp } = await startServer({ EGRESS_STRICT: 'true', NODE_OPTIONS: '--require undici' });
    try {
      const { result } = await fetchThroughTool(mcp);

      expect(result).toBeSuccessful();
      expect(result.json()).toEqual({ status: 200, body: 'internal answer' });
      expect(proxied).toEqual([]);
    } finally {
      await mcp.disconnect();
      await server.stop();
    }
  }, 120_000);
});
