/**
 * E2E tests for the path parameters of the OpenAPI adapter
 *
 * A path value cannot contain `/` or `\`: the call fails with INVALID_PATH_PARAMETER and the API gets no request.
 * With `allowPathSlashes: true` a `/` is sent as `%2F`; a `\` and an empty, `.` or `..` segment are still refused.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { create } from '@frontmcp/sdk';
import { expect, McpTestClient, MockAPIServer, TestServer, type MockRequest } from '@frontmcp/testing';
import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

const spec = {
  openapi: '3.0.0',
  info: { title: 'Projects', version: '1.0.0' },
  paths: {
    '/projects/{id}/issues': {
      get: {
        operationId: 'listIssues',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'The issues', content: { 'application/json': { schema: {} } } } },
      },
    },
  },
};

describe('OpenAPI adapter: path parameters', () => {
  const received: string[] = [];
  let dir: string;
  let mockApi: MockAPIServer;
  let baseUrl: string;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'openapi-path-parameters-e2e-'));
    const specFile = path.join(dir, 'projects.json');
    await writeFile(specFile, JSON.stringify(spec));
    mockApi = new MockAPIServer({
      openApiSpec: spec,
      routes: [
        {
          method: 'GET',
          path: '/projects/:id/issues',
          handler: (req: MockRequest, res) => {
            received.push(req.url);
            res.json([{ title: 'First issue' }]);
          },
        },
      ],
    });
    baseUrl = (await mockApi.start()).baseUrl;
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-openapi/src/main-local-spec.ts',
      project: 'demo-e2e-openapi',
      env: { OPENAPI_SPEC_URL: specFile, OPENAPI_BASE_URL: baseUrl },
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
    await mockApi?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    received.length = 0;
  });

  it('sends an id without a slash, and a slash in a query value', async () => {
    const result = await client.tools.call('listIssues', { id: 'website v1.2', search: 'a/b' });

    expect(result).toBeSuccessful();
    expect(received).toEqual([expect.stringMatching(/\/projects\/website%20v1\.2\/issues\?search=a%2Fb$/)]);
  });

  it.each(['group/project', 'group\\project'])('sends no request for an id of %j', async (id) => {
    const result = await client.tools.call('listIssues', { id });

    expect(result).toBeError();
    expect(result.raw._meta).toMatchObject({ code: 'INVALID_PATH_PARAMETER' });
    expect(result).toHaveTextContent("Path parameter 'id' of operation 'listIssues' cannot contain '/' or '\\'");
    expect(received).toEqual([]);
  });

  it('sends a slash as %2F with allowPathSlashes, and no request for a dot segment', async () => {
    const direct = await create({
      info: { name: 'path-slashes', version: '1.0.0' },
      adapters: [OpenapiAdapter.init({ name: 'projects', spec, baseUrl, allowPathSlashes: true })],
    });
    try {
      const sent = await direct.callTool('listIssues', { id: 'group/project' });
      const refused = await direct.callTool('listIssues', { id: 'group/../project' });

      expect(sent.isError).toBeFalsy();
      expect(refused).toMatchObject({ isError: true, _meta: { code: 'INVALID_PATH_PARAMETER' } });
      expect(received).toEqual([expect.stringMatching(/\/projects\/group%2Fproject\/issues$/)]);
    } finally {
      await direct.dispose();
    }
  });
});
