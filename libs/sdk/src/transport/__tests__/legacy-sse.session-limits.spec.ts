/**
 * A legacy SSE stream is a session of `transport.sessions.maxSessions`: past the limit it is answered 503, and its place
 * is free again once the stream closed, also when its client left before the stream opened.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { TransportService } from '../transport.registry';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

describe('legacy SSE sessions and maxSessions', () => {
  let server: http.Server;
  let service: TransportService;
  let port: number;
  /** Have the session wait for its client to leave, as a slow check of the client's token does. */
  let waitForClose = false;
  const streams: http.ClientRequest[] = [];

  beforeAll(async () => {
    const create = TransportService.prototype.createTransporter;
    jest.spyOn(TransportService.prototype, 'createTransporter').mockImplementation(async function (
      this: TransportService,
      ...args
    ) {
      service = this;
      if (waitForClose)
        await new Promise((closed) => (args[3] as unknown as http.ServerResponse).once('close', closed));
      return create.apply(service, args);
    });
    server = http.createServer(
      (await FrontMcpInstance.createHandler({
        info: { name: 'sse-session-limits', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
        transport: { sessions: { maxSessions: 1 } },
      } as FrontMcpConfigInput)) as http.RequestListener,
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    for (const stream of streams) stream.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  function openStream(): { request: http.ClientRequest; answer: Promise<http.IncomingMessage> } {
    const request = http.request({ host: '127.0.0.1', port, path: '/sse', agent: false });
    request.setHeader('accept', 'text/event-stream');
    const answer = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.on('response', resolve).on('error', reject);
    });
    request.end();
    streams.push(request);
    return { request, answer };
  }

  async function untilNoSession(): Promise<void> {
    for (const deadline = Date.now() + 5_000; service.sessionCount > 0 && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(service.sessionCount).toBe(0);
  }

  it('answers a stream past the limit with 503, and opens one when the first has closed', async () => {
    const first = openStream();
    expect((await first.answer).statusCode).toBe(200);
    expect(service.sessionCount).toBe(1);

    const refused = await openStream().answer;
    let body = '';
    for await (const chunk of refused) body += chunk;
    expect(refused.statusCode).toBe(503);
    expect(JSON.parse(body)).toMatchObject({ error: { data: { code: 'SESSION_LIMIT_REACHED' } } });

    (await first.answer).on('error', () => undefined);
    first.request.destroy();
    await untilNoSession();
    const next = openStream();
    expect((await next.answer).statusCode).toBe(200);
    next.request.destroy();
    await untilNoSession();
  });

  it('keeps no session for a client that left before its stream opened', async () => {
    waitForClose = true;
    const { request, answer } = openStream();
    answer.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    request.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    waitForClose = false;

    await untilNoSession();
    expect((await openStream().answer).statusCode).toBe(200);
  });
});
