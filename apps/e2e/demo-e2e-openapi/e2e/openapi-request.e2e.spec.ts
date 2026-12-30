/**
 * E2E tests of the requests an OpenAPI adapter sends: the value of a body that is a list, a cookie credential as it is
 * given, no request with a part of the credentials, and arguments checked against every part of a schema that can be read.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const responses = { '200': { description: 'ok' } };
const bodyOf = (mediaType: string, schema: object) => ({ required: true, content: { [mediaType]: { schema } } });
const words = { type: 'array', items: { type: 'string', pattern: '^\\p{L}+$' } };
const SPEC = {
  openapi: '3.1.0',
  info: { title: 'Words', version: '1.0.0' },
  components: {
    securitySchemes: {
      Session: { type: 'apiKey', in: 'cookie', name: 'sid' },
      AppKey: { type: 'apiKey', in: 'header', name: 'X-App-Key' },
    },
  },
  security: [{ Session: [] }],
  paths: {
    '/words': {
      put: { operationId: 'putWords', requestBody: bodyOf('application/json', words), responses },
      delete: { operationId: 'deleteWords', security: [{ Session: [], AppKey: [] }], responses },
    },
    '/form': {
      post: {
        operationId: 'postForm',
        requestBody: bodyOf('application/x-www-form-urlencoded', {
          type: 'object',
          properties: { name: { type: 'string' } },
        }),
        responses,
      },
    },
  },
};

describe('the requests of an OpenAPI adapter', () => {
  const requests: { method?: string; cookie?: string; body: string }[] = [];
  let directory: string;
  let api: Server;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'openapi-request-e2e-'));
    const specFile = path.join(directory, 'words.json');
    await writeFile(specFile, JSON.stringify(SPEC));
    api = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const { method, headers } = request;
      requests.push({ method, cookie: headers.cookie, body: Buffer.concat(chunks).toString() });
      response.setHeader('content-type', 'application/json').end('{}');
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-openapi/src/main-request.ts',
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

  beforeEach(() => requests.splice(0));

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await new Promise((resolve) => api.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  it('have a list as the body, and the cookie credential as it is given', async () => {
    const result = await client.tools.call('putWords', { body: ['Käse', 'été'] });

    expect(result).toBeSuccessful();
    expect(requests).toEqual([{ method: 'PUT', cookie: 'sid=made-up==', body: '["Käse","été"]' }]);
  });

  it('are not sent for an argument that a pattern of the document refuses', async () => {
    const result = await client.tools.call('putWords', { body: ['a1'] });

    expect(result).toBeError();
    expect(requests).toEqual([]);
  });

  it('are not sent with a part of the credentials', async () => {
    const result = await client.tools.call('deleteWords', {});

    expect(result).toBeError();
    expect(requests).toEqual([]);
  });

  it('are named at startup where their body is not sent in its own media type', () => {
    expect(server.getLogs().join('')).toContain('(POST /form: application/x-www-form-urlencoded)');
  });
});
