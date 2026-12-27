/**
 * E2E tests for the `pattern` of an OpenAPI request body property, over HTTP:
 * - a pattern with overlapping adjacent quantifiers (`^Bearer\s+(.+)$`) is checked like any other: a value of usual
 *   length is sent, and one that it would take too many steps to match is refused at once and not sent;
 * - a pattern without them (`^[A-Z]+[a-z]+$`) is checked too, without flags, and a value it refuses is not sent.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { expect, McpTestClient, MockAPIServer, TestServer, type MockRequest } from '@frontmcp/testing';

const spec = {
  openapi: '3.0.0',
  info: { title: 'Sessions', version: '1.0.0' },
  paths: {
    '/sessions': {
      post: {
        operationId: 'getSession',
        summary: 'Open a session',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  authorization: { type: 'string', pattern: '^Bearer\\s+(.+)$' },
                  name: { type: 'string', pattern: '^[A-Z]+[a-z]+$' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'The session', content: { 'application/json': { schema: {} } } } },
      },
    },
  },
};

describe('OpenAPI adapter — request body patterns', () => {
  const received: unknown[] = [];
  let dir: string;
  let mockApi: MockAPIServer;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'openapi-pattern-e2e-'));
    const specFile = path.join(dir, 'sessions.json');
    await writeFile(specFile, JSON.stringify(spec));
    mockApi = new MockAPIServer({
      openApiSpec: spec,
      routes: [
        {
          method: 'POST',
          path: '/sessions',
          handler: (req: MockRequest, res) => {
            received.push(req.body);
            res.json({ ok: true });
          },
        },
      ],
    });
    const baseUrl = (await mockApi.start()).baseUrl;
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

  it('checks a pattern with overlapping quantifiers, and sends a value of usual length', async () => {
    expect(await client.tools.call('getSession', { authorization: 'Basic abc', name: 'Ada' })).toBeError(
      'INVALID_INPUT',
    );
    expect(received).toEqual([]);

    const authorization = `Bearer ${'a1B2'.repeat(500)}`;
    expect(await client.tools.call('getSession', { authorization, name: 'Ada' })).toBeSuccessful();
    expect(received).toEqual([{ authorization, name: 'Ada' }]);
  });

  it('refuses a value that such a pattern would take too many steps to match, at once, and sends nothing', async () => {
    const authorization = `Bearer${'\t'.repeat(40_000)}\n`;
    const started = performance.now();
    const result = await client.tools.call('getSession', { authorization, name: 'Ada' });

    expect(result).toBeError('INVALID_INPUT');
    expect(result).toHaveTextContent('is not matched with the pattern');
    expect(performance.now() - started).toBeLessThan(2000);
    expect(received).toEqual([]);
  });

  it('checks a pattern without overlapping quantifiers, without flags, and sends nothing it refuses', async () => {
    expect(await client.tools.call('getSession', { name: 'ada' })).toBeError();
    expect(await client.tools.call('getSession', { name: 'ADA' })).toBeError();
    expect(received).toEqual([]);

    expect(await client.tools.call('getSession', { name: 'Ada' })).toBeSuccessful();
    expect(received).toEqual([{ name: 'Ada' }]);
  });
});
