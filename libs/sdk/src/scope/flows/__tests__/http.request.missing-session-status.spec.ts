/**
 * A JSON-RPC request other than `initialize` that carries no session id is answered with the JSON-RPC error -32600.
 * Its HTTP status is 200 unless `transport.sessions.missingSessionStatus` is 400, the status the MCP spec says a
 * server SHOULD answer; the first 200 logs a warning naming the option.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'MissingSessionWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

interface Listening {
  post(body: unknown): Promise<Response>;
  close(): Promise<void>;
}

/** A Node server of the session pipeline, listening on a free port. */
async function listen(sessions?: { missingSessionStatus?: 200 | 400 }): Promise<Listening> {
  const handler = (await FrontMcpInstance.createHandler({
    info: { name: 'missing-session', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    ...(sessions && { transport: { sessions } }),
  } as FrontMcpConfigInput)) as http.RequestListener;
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    post: (body) =>
      fetch(`${origin}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(body),
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const TOOLS_LIST = { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} };

const NOTE = 'Set transport.sessions.missingSessionStatus to 400';

describe('a JSON-RPC request without a session id', () => {
  let server: Listening | undefined;

  beforeEach(() => {
    warnings.length = 0;
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  // First: the warning is logged once per process, so this runs before the default logs it
  it('is answered 400 with the same -32600 body when missingSessionStatus is 400, without the warning', async () => {
    server = await listen({ missingSessionStatus: 400 });

    const response = await server.post(TOOLS_LIST);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ jsonrpc: '2.0', id: 7, error: { code: -32600 } });
    expect(warnings.filter((message) => message.includes(NOTE))).toHaveLength(0);
  });

  it('is answered 200 with -32600 by default, with one warning naming the option', async () => {
    server = await listen();

    const first = await server.post(TOOLS_LIST);
    const second = await server.post(TOOLS_LIST);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ jsonrpc: '2.0', id: 7, error: { code: -32600 } });
    expect(warnings.filter((message) => message.includes(NOTE))).toHaveLength(1);
  });

  it('still lets initialize in when missingSessionStatus is 400', async () => {
    server = await listen({ missingSessionStatus: 400 });

    const response = await server.post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '1.0.0' } },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeTruthy();
  });

  it('refuses a missingSessionStatus other than 200 or 400 at startup', async () => {
    await expect(listen({ missingSessionStatus: 404 as 400 })).rejects.toThrow();
  });
});
