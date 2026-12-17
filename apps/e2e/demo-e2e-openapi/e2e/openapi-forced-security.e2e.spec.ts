/**
 * `forceJwtSecurity` on an OpenAPI 3.2 document: the tool of every operation sends the token,
 * the `query` operation and the `additionalOperations` ones included.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const STATIC_JWT = 'forced-scheme-token';

interface ReceivedRequest {
  method: string | undefined;
  authorization: string | undefined;
}

describe('OpenAPI adapter: forceJwtSecurity on an OpenAPI 3.2 document', () => {
  const received: ReceivedRequest[] = [];
  let upstream: Server;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    upstream = createServer((request, response) => {
      received.push({ method: request.method, authorization: request.headers.authorization });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { port } = upstream.address() as AddressInfo;

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-openapi/src/forced-security-main.ts',
      project: 'demo-e2e-openapi',
      env: {
        OPENAPI_BASE_URL: `http://127.0.0.1:${port}`,
        STATIC_AUTH_JWT: STATIC_JWT,
      },
      startupTimeout: 30000,
      debug: false,
    });

    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      publicMode: true,
    }).buildAndConnect();
  }, 60000);

  afterAll(async () => {
    if (client) await client.disconnect();
    if (server) await server.stop();
    if (upstream) await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  beforeEach(() => {
    received.length = 0;
  });

  it('generates a tool for each operation of the document', async () => {
    const tools = await client.tools.list();

    expect(tools.map((tool) => tool.name).sort()).toEqual(['listItems', 'purgeItems', 'searchItems']);
  });

  it.each([
    ['listItems', 'GET'],
    ['searchItems', 'QUERY'],
    ['purgeItems', 'PURGE'],
  ])('%s sends the token with its %s request', async (toolName, method) => {
    const result = await client.tools.call(toolName, {});

    expect(result.isSuccess).toBe(true);
    expect(received).toEqual([{ method, authorization: `Bearer ${STATIC_JWT}` }]);
  });
});
