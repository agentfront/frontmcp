/**
 * An argument that a call mirrors into an `Mcp-Param-*` header is compared with the header, whether the tool is the
 * server's own or a remote app's that is not loaded yet, and whether the client names the protocol version or not.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, tool } from '../../../common';
import { mcpClientServiceOf } from '../../../remote-mcp/remote-entries';
import { HealthChecker } from '../../../remote-mcp/resilience/health-check';
import { type Scope } from '../../../scope/scope.instance';

const HEADER_MISMATCH = -32020;
const region = z.string().meta({ 'x-mcp-header': 'Region' });

@App({
  id: 'desk',
  name: 'Desk',
  tools: [tool({ name: 'report', inputSchema: { region } })(async ({ region: named }) => named)],
})
class DeskApp {}

const REMOTE_RESULTS: Record<string, unknown> = {
  initialize: {
    protocolVersion: '2025-06-18',
    capabilities: { tools: {} },
    serverInfo: { name: 'crm', version: '1.0.0' },
  },
  'tools/list': {
    tools: [
      {
        name: 'report',
        inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } },
      },
    ],
  },
  'tools/call': { content: [{ type: 'text', text: 'done' }] },
};

const crm = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    if (request.method !== 'POST') return void response.writeHead(405).end();
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
    if (id === undefined) return void response.writeHead(202).end();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result: REMOTE_RESULTS[method] ?? {} }));
  });
});

describe('the first call of a remote app', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    // The timeout of a health check would outlast the test
    jest.spyOn(HealthChecker.prototype, 'start').mockReturnValue(undefined);
    await new Promise<void>((resolve) => crm.listen(0, '127.0.0.1', resolve));
  });

  beforeEach(async () => {
    const url = `http://127.0.0.1:${(crm.address() as AddressInfo).port}/`;
    server = await createTestFetchServer({
      info: { name: 'gateway', version: '1.0.0' },
      apps: [App.remote(url, { name: 'crm', namespace: 'crm' })],
      auth: { mode: 'public' },
    });
  });

  afterEach(async () => {
    await mcpClientServiceOf(server.instance.getScopes()[0] as Scope).dispose();
    await server.instance.shutdown();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    crm.closeAllConnections();
    await new Promise<void>((resolve) => crm.close(() => resolve()));
  });

  const callWith = (headers: Record<string, string>) =>
    rpc20260728(server.handler, 'tools/call', { name: 'crm.report', arguments: { region: 'eu' } }, { headers });

  it.each<[string, Record<string, string>]>([
    ['names another value', { 'mcp-param-region': 'us' }],
    ['leaves the header out', {}],
  ])('is refused when it %s', async (_case, headers) => {
    const { status, message } = await callWith(headers);

    expect([status, message.error?.code]).toEqual([400, HEADER_MISMATCH]);
  });

  it('runs with the right header', async () => {
    const { message } = await callWith({ 'mcp-param-region': 'eu' });

    expect(message.error).toBeUndefined();
    expect(message.result?.['content']).toEqual([{ type: 'text', text: 'done' }]);
  });
});

describe('a call that names no protocol version, on a server that serves 2026-07-28 by default', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'public' },
      transport: { defaultProtocolVersion: '2026-07-28' },
    });
  });

  afterAll(async () => {
    await server.instance.shutdown();
  });

  async function callWith(headers: Record<string, string>): Promise<JsonRpcMessage> {
    const response = await server.handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'report', arguments: { region: 'eu' } },
        }),
      }),
    );
    const text = await response.text();
    const event = text.split('\n').find((line) => line.startsWith('data:'));
    return JSON.parse(event ? event.slice('data:'.length) : text) as JsonRpcMessage;
  }

  it.each<Record<string, string>>([{}, { 'mcp-name': 'report' }])(
    'is refused when a header names another value, with the headers %j',
    async (headers) => {
      const { error } = await callWith({ ...headers, 'mcp-param-region': 'us' });

      expect(error?.code).toBe(HEADER_MISMATCH);
    },
  );

  it.each<Record<string, string>>([{}, { 'mcp-param-region': 'eu' }])('runs with the headers %j', async (headers) => {
    const { error, result } = await callWith(headers);

    expect(error).toBeUndefined();
    expect(JSON.stringify(result)).toContain('eu');
  });
});
