/**
 * A message of a service connection whose channel asks a remote app that is sent the caller's token. The message has no
 * caller, so the call goes out as one of a client without a token.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import { createTestCallers } from '../../__test-utils__/helpers/callers.helpers';
import { App, Channel, ChannelContext, LogLevel, type ChannelNotification } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { mcpClientServiceOf } from '../../remote-mcp/remote-entries';
import { HealthChecker } from '../../remote-mcp/resilience/health-check';
import { type Scope } from '../../scope/scope.instance';

/** The `Authorization` of each tool call the remote app got, or `'none'`. */
const calls: string[] = [];

const RESULTS: Record<string, unknown> = {
  initialize: {
    protocolVersion: '2025-06-18',
    capabilities: { tools: {} },
    serverInfo: { name: 'crm', version: '1.0.0' },
  },
  'tools/list': { tools: [{ name: 'opening_hours', inputSchema: { type: 'object' } }] },
  'tools/call': { content: [{ type: 'text', text: 'nine to five' }] },
};

/** A remote MCP server that answers anyone. */
const crm = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    if (request.method !== 'POST') return void response.writeHead(405).end();
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
    if (id === undefined) return void response.writeHead(202).end();
    if (method === 'tools/call') calls.push(request.headers.authorization ?? 'none');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result: RESULTS[method] ?? {} }));
  });
});

/** The service sends a message over the connection. */
let receive: (text: string) => void;
const answers: unknown[] = [];

@Channel({ name: 'chat', source: { type: 'service', service: 'chat' } })
class ChatChannel extends ChannelContext {
  override async onConnect(): Promise<void> {
    receive = (text) => this.pushIncoming(text);
  }

  async onEvent(): Promise<ChannelNotification> {
    const { content } = await this.callTool('crm:opening_hours', {});
    answers.push(content);
    return { content: 'answered' };
  }
}

@App({ id: 'desk', name: 'Desk', channels: [ChatChannel] })
class DeskApp {}

describe("a message of a service connection whose channel asks a remote app that is sent the caller's token", () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    // The timeout of a health check would outlast the test
    jest.spyOn(HealthChecker.prototype, 'start').mockReturnValue(undefined);
    await new Promise<void>((resolve) => crm.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(crm.address() as AddressInfo).port}/mcp`;
    server = await FrontMcpInstance.createDirect({
      info: { name: 'desk', version: '1.0.0' },
      // Only a transparent server may pass its callers' tokens on
      auth: (await createTestCallers([])).auth,
      apps: [DeskApp, App.remote(url, { name: 'crm', remoteAuth: { mode: 'forward' } })],
      logging: { level: LogLevel.Off },
      channels: { enabled: true },
    });
  });

  afterAll(async () => {
    await mcpClientServiceOf((server as unknown as { scope: Scope }).scope).dispose();
    await server.dispose();
    crm.closeAllConnections();
    await new Promise<void>((resolve) => crm.close(() => resolve()));
    jest.restoreAllMocks();
  });

  it('sends the call without a token', async () => {
    receive('When are you open?');
    await waitFor(() => answers.length > 0, { interval: 2 });

    expect(calls).toEqual(['none']);
    expect(answers).toEqual([[{ type: 'text', text: 'nine to five' }]]);
  });
});
