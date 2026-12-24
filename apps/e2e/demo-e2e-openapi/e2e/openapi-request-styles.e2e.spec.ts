/**
 * E2E tests for the requests of the OpenAPI adapter
 *
 * Parameters and bodies are sent as the OpenAPI document describes them: lists and objects by their `style`, and a body
 * in the media type of its operation.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { text } from 'node:stream/consumers';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const list = { type: 'array', items: { type: 'string' } };
const responses = { '200': { description: 'ok', content: { 'application/json': { schema: {} } } } };
const bodyOf = (mediaType: string) => ({
  content: {
    [mediaType]: {
      schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, tags: list } },
    },
  },
});

const spec = {
  openapi: '3.1.0',
  info: { title: 'Orders', version: '1.0.0' },
  paths: {
    '/orders/{ids}': {
      get: {
        operationId: 'getOrders',
        parameters: [
          { name: 'ids', in: 'path', required: true, schema: list },
          { name: 'filter', in: 'query', style: 'deepObject', explode: true, schema: { type: 'object' } },
          { name: 'x-fields', in: 'header', schema: list },
        ],
        responses,
      },
    },
    '/orders': {
      post: { operationId: 'createOrder', requestBody: bodyOf('application/x-www-form-urlencoded'), responses },
      put: { operationId: 'importOrder', requestBody: bodyOf('multipart/form-data'), responses },
    },
  },
};

describe('OpenAPI adapter: request styles', () => {
  const received: { request: IncomingMessage; body: string }[] = [];
  let dir: string;
  let api: Server;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'openapi-request-styles-e2e-'));
    const specFile = path.join(dir, 'orders.json');
    await writeFile(specFile, JSON.stringify(spec));
    api = createServer(async (request, response) => {
      received.push({ request, body: await text(request) });
      response.setHeader('content-type', 'application/json').end('{"ok":true}');
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-openapi/src/main-local-spec.ts',
      project: 'demo-e2e-openapi',
      env: {
        OPENAPI_SPEC_URL: specFile,
        OPENAPI_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      },
      startupTimeout: 30000,
    });
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      publicMode: true,
    }).buildAndConnect();
  }, 60000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    api?.closeAllConnections();
    api?.close();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    received.length = 0;
  });

  it('sends lists and objects in the path, the query and a header', async () => {
    const result = await client.tools.call('getOrders', {
      ids: ['7', 'a b'],
      filter: { state: 'open now', page: { size: 5 } },
      'x-fields': ['id', 'total'],
    });

    expect(result).toBeSuccessful();
    expect(received.map(({ request }) => [request.url, request.headers['x-fields']])).toEqual([
      ['/orders/7,a%20b?filter%5Bstate%5D=open%20now&filter%5Bpage%5D%5Bsize%5D=5', 'id,total'],
    ]);
  });

  it('sends a form', async () => {
    const result = await client.tools.call('createOrder', { name: 'Pens & ink', tags: ['a', 'b'] });

    expect(result).toBeSuccessful();
    expect(received.map(({ request, body }) => [request.headers['content-type'], body])).toEqual([
      ['application/x-www-form-urlencoded', 'name=Pens+%26+ink&tags=a&tags=b'],
    ]);
  });

  it('sends a multipart body', async () => {
    const result = await client.tools.call('importOrder', { name: 'Pens & ink' });

    expect(result).toBeSuccessful();
    const [{ request, body }] = received;
    const headers = { 'content-type': request.headers['content-type'] ?? '' };
    const form = await new Response(body, { headers }).formData();
    expect([...form.entries()]).toEqual([['name', 'Pens & ink']]);
  });
});
