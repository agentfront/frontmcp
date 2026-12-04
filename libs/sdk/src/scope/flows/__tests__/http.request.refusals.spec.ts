/**
 * Every refusal on the MCP endpoint is a JSON-RPC error envelope with `data.code`, answered by the Node host
 * through the `http:request` flow (#1704): a 401 with its `WWW-Authenticate` challenge, a 415, an unknown session's
 * 404, and an error thrown out of the flow, which answered `{ error: message }` or a plain-text 500 in 1.x. The
 * health route keeps its own format.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import {
  App,
  FlowHooksOf,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type ServerRequest,
} from '../../../common';
import { PublicMcpError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const HttpHook = FlowHooksOf('http:request');
const STATIC_KEY = 'refusals-static-key-0123456789';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

/** Throws out of the flow when the request asks it to, as a hook or stage with a bug or a refusal would. */
@Plugin({ name: 'refusal-probe' })
class RefusalProbe {
  @HttpHook.Will('router')
  throwWhenAsked(ctx: { rawInput: { request: ServerRequest } }) {
    const probe = ctx?.rawInput?.request?.headers?.['x-probe'];
    if (probe === 'public') throw new PublicMcpError('The desk is closed today', 'DESK_CLOSED', 409);
    if (probe === 'internal') throw new Error('postgres://user:hunter2@db/desk refused the connection');
  }
}

interface Listening {
  origin: string;
  post(body: unknown, headers?: Record<string, string>): Promise<Response>;
  close(): Promise<void>;
}

async function listen(config: Partial<FrontMcpConfigInput> = {}): Promise<Listening> {
  const handler = (await FrontMcpInstance.createHandler({
    info: { name: 'refusals', version: '1.0.0' },
    apps: [DeskApp],
    plugins: [RefusalProbe],
    logging: { level: LogLevel.Error, enableConsole: false },
    ...config,
  } as FrontMcpConfigInput)) as http.RequestListener;
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    post: (body, headers = {}) =>
      fetch(`${origin}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const TOOLS_LIST = { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} };

describe('refusals on the MCP endpoint of a public server', () => {
  let server: Listening;

  beforeAll(async () => {
    server = await listen();
  });

  afterAll(() => server.close());

  it('answers a POST that is not JSON 415 with -32600 UNSUPPORTED_MEDIA_TYPE and id null', async () => {
    const response = await server.post('{"jsonrpc":"2.0","id":3,"method":"tools/list"}', {
      'content-type': 'text/plain',
    });

    expect(response.status).toBe(415);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, data: { code: 'UNSUPPORTED_MEDIA_TYPE', errorId: expect.any(String) } },
    });
  });

  it('answers a session it does not hold 404 with -32600 SESSION_NOT_FOUND and the request id', async () => {
    const response = await server.post(TOOLS_LIST, { 'mcp-session-id': 'not-a-session-this-server-issued' });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 11,
      error: { code: -32600, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND' } },
    });
  });

  it('answers a DELETE of a session it does not hold 404 as JSON-RPC, not text/plain', async () => {
    const response = await fetch(`${server.origin}/`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': 'not-a-session-this-server-issued' },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, data: { code: 'SESSION_NOT_FOUND' } },
    });
  });

  it('answers a PublicMcpError thrown out of the flow at its status as JSON-RPC, not { error: message }', async () => {
    const response = await server.post(TOOLS_LIST, { 'x-probe': 'public' });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 11,
      error: { code: -32603, message: 'The desk is closed today', data: { code: 'DESK_CLOSED' } },
    });
  });

  it('answers any other error thrown out of the flow 500, masked in production, not text/plain', async () => {
    const previous = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    const response = await server.post(TOOLS_LIST, { 'x-probe': 'internal' }).finally(() => {
      process.env['NODE_ENV'] = previous;
    });

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({
      jsonrpc: '2.0',
      id: 11,
      error: { code: -32603, data: { code: 'SERVER_ERROR', errorId: expect.any(String) } },
    });
    expect(text).not.toContain('hunter2');
  });

  it('keeps the health route’s own format', async () => {
    const response = await fetch(`${server.origin}/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('jsonrpc');
  });
});

describe('refusals on the MCP endpoint of a static-key server', () => {
  let server: Listening;

  beforeAll(async () => {
    server = await listen({ auth: { mode: 'static', tokens: [STATIC_KEY] } } as Partial<FrontMcpConfigInput>);
  });

  afterAll(() => server.close());

  it('answers a call without the key 401 with -32001 UNAUTHORIZED and a WWW-Authenticate challenge', async () => {
    const response = await server.post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'spec', version: '1.0.0' } },
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32001, data: { code: 'UNAUTHORIZED' } },
    });
  });
});
