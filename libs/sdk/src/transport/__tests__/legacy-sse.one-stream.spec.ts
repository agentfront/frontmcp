/**
 * A legacy SSE session has one stream, also when two requests for it arrive at the same moment, as when a client whose
 * stream broke opens it again: the first one opens the stream, and the other is answered 409.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { createTestJwtIssuer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { NotificationService } from '../../notification/notification.service';
import { TransportService } from '../transport.registry';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

describe('two streams of one legacy SSE session that are opened at the same moment', () => {
  let server: http.Server;
  let authorization: string;
  const requests: http.ClientRequest[] = [];
  /** Waits before each transport of a session is made. */
  let beforeCreation: () => Promise<void>;

  beforeAll(async () => {
    const issuer = await createTestJwtIssuer('https://idp.example.com');
    authorization = `Bearer ${await issuer.sign({}, 'nour')}`;
    type Internals = { reserveSessionPlace(holder: string): Promise<() => void> };
    const internals = TransportService.prototype as unknown as Internals;
    const reserve = internals.reserveSessionPlace;
    jest.spyOn(internals, 'reserveSessionPlace').mockImplementation(async function (this: Internals, holder) {
      await beforeCreation();
      return reserve.call(this, holder);
    });
    server = http.createServer(
      (await FrontMcpInstance.createHandler({
        info: { name: 'sse-one-stream', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
        auth: {
          mode: 'transparent',
          provider: issuer.issuer,
          providerConfig: { jwks: issuer.jwks },
          requireAudience: false,
        },
      } as FrontMcpConfigInput)) as http.RequestListener,
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  beforeEach(() => {
    beforeCreation = async () => undefined;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    for (const request of requests) request.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  function send(method: string, path: string, body?: object) {
    const { port } = server.address() as AddressInfo;
    const headers = {
      authorization,
      accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      ...(body ? { 'content-type': 'application/json' } : {}),
    };
    const request = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false });
    requests.push(request);
    const answer = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.on('response', resolve).on('error', reject);
    });
    answer.then((response) => response.on('error', () => undefined)).catch(() => undefined);
    request.end(body && JSON.stringify(body));
    return { request, answer };
  }
  const nextText = (stream: http.IncomingMessage) =>
    new Promise<string>((resolve) => stream.once('data', (chunk) => resolve(String(chunk))));
  const pause = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

  /** The id of a session whose stream broke, and which the session store still names as open. */
  async function sessionWithoutStream(): Promise<string> {
    const { request, answer } = send('GET', '/sse');
    const endpoint = await nextText(await answer);
    request.destroy();
    await pause();
    jest.spyOn(TransportService.prototype, 'isSessionOpen').mockResolvedValue(true);
    jest.spyOn(NotificationService.prototype, 'isSessionTerminated').mockReturnValue(false);
    return /sessionId=([^\s&]+)/.exec(endpoint)?.[1] ?? '';
  }

  /** Two requests for the stream of the session, the second one while the first is being opened. */
  async function openTwice(sessionId: string) {
    let goOn: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => (goOn = resolve));
    beforeCreation = () => waiting;
    const first = send('GET', `/sse?sessionId=${sessionId}`);
    await pause();
    const second = send('GET', `/sse?sessionId=${sessionId}`);
    await pause();
    return { first, second, goOn };
  }

  async function expectServed(stream: http.IncomingMessage, sessionId: string): Promise<void> {
    expect(stream.statusCode).toBe(200);
    expect(await nextText(stream)).toContain('event: endpoint');
    const message = nextText(stream);
    const accepted = await send('POST', `/message?sessionId=${sessionId}`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    }).answer;
    accepted.resume();
    expect(accepted.statusCode).toBe(202);
    expect(await message).toContain('ping');
  }

  it('answers the second with 409, and serves the session on the first', async () => {
    const sessionId = await sessionWithoutStream();
    const { first, second, goOn } = await openTwice(sessionId);
    goOn();

    await expectServed(await first.answer, sessionId);
    const refused = await Promise.race([second.answer, pause(1_000)]);
    expect((refused as http.IncomingMessage | undefined)?.statusCode).toBe(409);
  });

  it('serves the session on the first when the client of the second has left', async () => {
    const sessionId = await sessionWithoutStream();
    const { first, second, goOn } = await openTwice(sessionId);
    second.request.destroy();
    await pause();
    goOn();

    await expectServed(await first.answer, sessionId);
  });
});
