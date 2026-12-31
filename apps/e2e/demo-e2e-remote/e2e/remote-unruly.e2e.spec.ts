/** A gateway in front of a remote whose schemas, answers and lists are not as they should be. */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test } from '@frontmcp/testing';

const levels = (count: number) => {
  let value: object = {};
  for (let level = 0; level < count; level += 1) value = { inner: value };
  return value;
};
const folder = (kind: string) => ({
  type: 'object',
  properties: { kind: { const: kind }, inner: { $ref: '#/$defs/folder' } },
  required: ['kind'],
});

const OUTPUT_SCHEMAS: Record<string, object | undefined> = {
  folders: {
    type: 'object',
    $defs: { folder: { anyOf: [folder('a'), folder('b')] } },
    properties: { inner: { $ref: '#/$defs/folder' } },
  },
  broken: { type: 'object', properties: { total: { type: 'money' } } },
  total: { type: 'object', properties: { total: { type: 'integer' } } },
  question: undefined,
  refused: undefined,
  oversized: undefined,
  streamed: undefined,
};
const ANSWERS: Record<string, object> = {
  folders: { content: [], structuredContent: levels(60) },
  broken: { content: [{ type: 'text', text: 'unchecked' }], structuredContent: { total: 3 } },
  total: { content: [], structuredContent: { total: 'three' } },
  question: { content: [], resultType: 'input_required', inputRequests: {} },
  oversized: { content: [{ type: 'text', text: 'x'.repeat(17 * 1024 * 1024) }] },
  streamed: { content: [{ type: 'text', text: 'the last of the stream' }] },
};

/** Pages that tools of the remote name: one that the server's own widget has, and one of the remote itself. */
const PAGES: Record<string, string> = { total: 'ui://widget/chart.html', question: 'ui://widget/question.html' };

const env: Record<string, string> = {};
const remote = http.createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  if (request.method !== 'POST') return void response.writeHead(405).end();
  const { id, method, params } = JSON.parse(body);
  if (id === undefined) return void response.writeHead(202).end();
  if (params?.name === 'refused') return void response.writeHead(403).end('Not for you');
  if (method === 'tools/call' && request.url?.startsWith('/keys/')) {
    response.writeHead(404, { 'content-type': 'application/json' });
    return void response.end(JSON.stringify({ error: `Cannot POST ${request.url}` }));
  }
  const results: Record<string, object> = {
    initialize: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'unruly', version: '1.0.0' },
    },
    'tools/list': {
      tools: Object.entries(OUTPUT_SCHEMAS).map(([name, outputSchema]) => ({
        name,
        inputSchema: { type: 'object' },
        outputSchema,
        ...(PAGES[name] && { _meta: { ui: { resourceUri: PAGES[name] } } }),
      })),
    },
    'resources/list': {
      resources: ['shop://prices', 'shop://terms', ...Object.values(PAGES)].map((uri) => ({ name: uri, uri })),
    },
    'resources/templates/list': { resourceTemplates: [] },
    'resources/read': { contents: [{ uri: params?.uri, text: 'text of the remote' }] },
    'tools/call': ANSWERS[params?.name],
  };
  if (params?.name === 'streamed') {
    // Three events of 8 MiB before the answer, with the line ending that a stream may also have
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let event = 0; event < 3; event += 1) response.write(`: ${'x'.repeat(8 * 1024 * 1024)}\r\r`);
    return void response.end(
      `data: ${JSON.stringify({ jsonrpc: '2.0', id, result: ANSWERS['streamed'] })}\r\r: end\r\r`,
    );
  }
  response
    .writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] ?? {} }));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
  env['UNRULY_URL'] = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`;
});

afterAll(() => {
  remote.closeAllConnections();
  remote.close();
});

test.describe('A remote app that does not behave', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-unruly.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env,
  });

  test('all its tools are listed, though one output schema cannot be compiled', async ({ mcp }) => {
    const names = (await mcp.tools.list()).map(({ name }) => name).filter((name) => !name.startsWith('moved:'));
    expect(names.map((name) => name.replace('unruly:', '')).sort()).toEqual([
      'broken',
      'chart',
      'folders',
      'oversized',
      'question',
      'refused',
      'streamed',
      'total',
    ]);
    expect(await mcp.tools.call('unruly:broken', {})).toHaveTextContent('unchecked');
  });

  test('an answer that takes too long to check is passed on, and others are checked', async ({ mcp }) => {
    const start = Date.now();
    expect(await mcp.tools.call('unruly:folders', {})).toBeSuccessful();
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(await mcp.tools.call('unruly:total', {})).toBeError();
  });

  test("an HTTP error is told with its status, and without the path of the remote's address", async ({ mcp }) => {
    const text = JSON.stringify((await mcp.tools.call('moved:total', {})).raw);
    expect(text).toContain('HTTP 404');
    expect(text).toContain('Cannot POST');
    expect(text).not.toContain('k-12345678');
  });

  test('a question of the remote is no result', async ({ mcp }) => {
    expect(await mcp.tools.call('unruly:question', {})).toHaveTextContent('with a question or a task');
  });

  test('an answer over 16 MiB is refused, and the remote stays open for the next call', async ({ mcp }) => {
    const { raw } = await mcp.tools.call('unruly:oversized', {});
    expect(JSON.stringify(raw)).toContain('exceeds the limit of 16777216 bytes');
    expect(await mcp.tools.call('unruly:broken', {})).toHaveTextContent('unchecked');
  });

  test('a stream over 16 MiB is read while each of its events is smaller', async ({ mcp }) => {
    expect(await mcp.tools.call('unruly:streamed', {})).toHaveTextContent('the last of the stream');
  });

  test('calls that the remote refuses leave it open for the next one', async ({ mcp }) => {
    for (let call = 0; call < 8; call += 1) {
      expect(await mcp.tools.call('unruly:refused', {})).toHaveTextContent('Not for you');
    }
    expect(await mcp.tools.call('unruly:broken', {})).toHaveTextContent('unchecked');
  });

  test("a tool is not listed with a page that is the server's own", async ({ mcp }) => {
    const tools = await mcp.tools.list();
    const pageOf = (name: string) =>
      (tools.find((tool) => tool.name === name)?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui
        ?.resourceUri;

    expect(pageOf('chart')).toBe(PAGES['total']);
    expect(pageOf('unruly:total')).toBeUndefined();
    expect(pageOf('unruly:question')).toBe(PAGES['question']);
    expect(await mcp.resources.read(PAGES['total'])).toHaveTextContent('chart of the server');
    expect(await mcp.resources.read(PAGES['question'])).toHaveTextContent('text of the remote');
  });

  test('a resource of the server serves its URI', async ({ mcp }) => {
    expect(await mcp.resources.read('shop://prices')).toHaveTextContent('prices of the server');
    expect(await mcp.resources.read('shop://terms')).toHaveTextContent('text of the remote');
  });
});
