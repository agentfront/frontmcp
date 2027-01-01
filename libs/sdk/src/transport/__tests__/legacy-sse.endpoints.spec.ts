/**
 * A legacy SSE session is served at two endpoints: `GET /sse` opens its one stream, `POST /message` takes its messages.
 * Any other request that names the session is answered with the refusal that fits it, and the session goes on.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { createTestJwtIssuer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

describe('the endpoints of a legacy SSE session', () => {
  let server: http.Server;
  let authorization: string;
  let sessionId: string;
  let stream: http.IncomingMessage;

  function send(method: string, path: string, body?: unknown): Promise<http.IncomingMessage> {
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const headers = {
        authorization,
        accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      };
      const request = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, resolve);
      request.on('error', reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  async function answerOf(method: string, path: string, body?: unknown) {
    const response = await send(method, `${path}?sessionId=${encodeURIComponent(sessionId)}`, body);
    let text = '';
    for await (const chunk of response) text += chunk;
    return { status: response.statusCode, allow: response.headers.allow, code: JSON.parse(text).error?.data?.code };
  }

  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

  beforeAll(async () => {
    const issuer = await createTestJwtIssuer('https://idp.example.com');
    authorization = `Bearer ${await issuer.sign({}, 'nour')}`;
    server = http.createServer(
      (await FrontMcpInstance.createHandler({
        info: { name: 'sse-endpoints', version: '1.0.0' },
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

    stream = await send('GET', '/sse');
    stream.on('error', () => undefined);
    const endpoint = await new Promise<string>((resolve) => stream.once('data', (chunk) => resolve(String(chunk))));
    sessionId = decodeURIComponent(/sessionId=([^\s&]+)/.exec(endpoint)?.[1] ?? '');
    expect(sessionId).not.toBe('');
  });

  afterAll(async () => {
    stream?.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('answers a second stream of the session with 409', async () => {
    expect(await answerOf('GET', '/sse')).toMatchObject({ status: 409, code: 'SESSION_STREAM_OPEN' });
  });

  it('answers another method on an endpoint with 405 and names the one it has', async () => {
    const notAllowed = { status: 405, code: 'METHOD_NOT_ALLOWED' };
    expect(await answerOf('POST', '/sse', list)).toEqual({ ...notAllowed, allow: 'GET' });
    expect(await answerOf('GET', '/message')).toEqual({ ...notAllowed, allow: 'POST' });
  });

  it('answers a request on another path with 404', async () => {
    expect(await answerOf('POST', '/', list)).toMatchObject({ status: 404, code: 'SESSION_NOT_FOUND' });
  });

  it('goes on serving the session on its stream', async () => {
    const message = new Promise<string>((resolve) => stream.once('data', (chunk) => resolve(String(chunk))));
    const accepted = await send('POST', `/message?sessionId=${encodeURIComponent(sessionId)}`, list);
    accepted.resume();
    expect(accepted.statusCode).toBe(202);
    expect(await message).toContain('ping');
  });
});
