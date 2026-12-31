/** What the transports log of a caller: the names of the headers of an answer, and a hash of the token. */
import 'reflect-metadata';

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { App, LogLevel, LogTransport, LogTransportInterface, type LogRecord } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const TOKEN = 'made-up-token-of-a-caller';
const lines: string[] = [];

@LogTransport({ name: 'KeptLines', description: 'Keeps the lines for assertions' })
class KeptLines extends LogTransportInterface {
  log({ message, args }: LogRecord): void {
    lines.push(`${message} ${JSON.stringify(args)}`);
  }
}

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const servers: http.Server[] = [];

async function startServer(): Promise<string> {
  const handler = (await FrontMcpInstance.createHandler({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'static', tokens: [TOKEN] },
    transport: { protocol: 'legacy' },
    logging: { level: LogLevel.Verbose, enableConsole: false, transports: [KeptLines] },
  })) as http.RequestListener;
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

function send(origin: string, body: object, sessionId?: string): Promise<Response> {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${TOKEN}`,
    ...(sessionId && { 'mcp-session-id': sessionId }),
  };
  return fetch(origin, { method: 'POST', headers, body: JSON.stringify(body) });
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'spec', version: '1.0.0' } },
};

describe('the lines of the transports at level verbose', () => {
  afterAll(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  });

  it('names the headers of an answer without their values, and the token by a hash', async () => {
    const [first, second] = [await startServer(), await startServer()];
    const opened = await send(first, INITIALIZE);
    await opened.text();
    const sessionId = opened.headers.get('mcp-session-id') ?? '';
    const elsewhere = await send(second, { jsonrpc: '2.0', id: 2, method: 'ping' }, sessionId);

    expect(elsewhere.status).toBe(404);
    expect(sessionId.length).toBeGreaterThan(30);
    const log = lines.join('\n');
    expect(log).toContain('"headerNames":["');
    expect(log).toMatch(/Session not initialized.*"tokenHash":"[0-9a-f]{12}"/);
    expect(log).toContain('onInitialize: creating transport');
    expect(log).not.toContain('tokenPrefix');
    expect(log).not.toContain(sessionId.slice(0, 30));
    expect(log).not.toContain(TOKEN.slice(0, 8));
  });
});
