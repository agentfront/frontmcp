/** A gateway reads up to 16 MiB of a remote's answer: the whole body, or each event of a stream. */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test } from '@frontmcp/testing';

const MIB = 1024 * 1024;
const TOOLS = ['echo', 'add'].map((name) => ({ name, inputSchema: { type: 'object' } }));

const env: Record<string, string> = {};
const remote = http.createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  if (request.method !== 'POST') return void response.writeHead(405).end();
  const { id, method, params } = JSON.parse(body);
  if (id === undefined) return void response.writeHead(202).end();
  const answer = (result: object) => JSON.stringify({ jsonrpc: '2.0', id, result });
  const text = (value: string) => ({ content: [{ type: 'text', text: value }] });

  if (params?.name === 'add') {
    // Three events of 8 MiB before the answer, with the line ending that a stream may also have
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let event = 0; event < 3; event += 1) response.write(`: ${'x'.repeat(8 * MIB)}\r\r`);
    return void response.end(`data: ${answer(text('the last of the stream'))}\r\r: end\r\r`);
  }
  const results: Record<string, object> = {
    initialize: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'large', version: '1.0.0' },
    },
    'tools/list': { tools: TOOLS },
    'resources/list': { resources: [{ name: 'Server Status', uri: 'status://server' }] },
    'resources/templates/list': { resourceTemplates: [] },
    'prompts/list': { prompts: [{ name: 'greeting' }] },
    'tools/call': text('x'.repeat(17 * MIB)),
  };
  response.writeHead(200, { 'content-type': 'application/json' }).end(answer(results[method] ?? {}));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => remote.listen(0, resolve));
  env['LOCAL_MCP_PORT'] = String((remote.address() as AddressInfo).port);
});

afterAll(() => {
  remote.closeAllConnections();
  remote.close();
});

test.describe('A remote with large answers', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-entries.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env,
  });

  test('an answer over 16 MiB is refused, and the log says why', async ({ mcp, server }) => {
    expect(await mcp.tools.call('echo', { message: 'large' })).toBeError();
    expect(server.getLogs().join('\n')).toContain('exceeds the limit of 16777216 bytes');
  });

  test('a stream over 16 MiB is read while each of its events is smaller', async ({ mcp }) => {
    expect(await mcp.tools.call('sum', { a: 1, b: 2 })).toHaveTextContent('the last of the stream');
  });
});
