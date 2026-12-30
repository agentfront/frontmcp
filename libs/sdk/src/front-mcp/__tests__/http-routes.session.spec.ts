/**
 * A custom route with `auth: true` continues the session its caller names, in the header or in the query, as
 * `session:verify` reads it.
 */
import 'reflect-metadata';

import { createServer, type RequestListener, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import { App, LogLevel, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../front-mcp';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const whoami = {
  method: 'GET' as const,
  path: '/whoami',
  auth: true,
  allowAnonymous: true,
  handler: (request: { authSession?: { user?: { sub?: string } } }, response: { json(body: unknown): void }) =>
    response.json({ sub: request.authSession?.user?.sub }),
};

describe('the session of a caller of a custom route', () => {
  let server: Server;
  let baseUrl: string;
  let sessionId: string;

  beforeAll(async () => {
    const config = {
      info: { name: 'route-server', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off, enableConsole: false },
      auth: { mode: 'public' },
      http: { routes: [whoami] },
    } as unknown as FrontMcpConfigInput;
    server = createServer((await FrontMcpInstance.createHandler(config)) as RequestListener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const clientInfo = { name: 'older-client', version: '1.0.0' };
    const opened = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo },
      }),
    });
    await opened.text();
    sessionId = opened.headers.get('mcp-session-id') as string;
  }, 30_000);

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  async function callerOf(query = '', headers: Record<string, string> = {}): Promise<string> {
    const response = await fetch(`${baseUrl}/whoami${query}`, { headers });
    return ((await response.json()) as { sub: string }).sub;
  }

  it('is the same one in the header and in the query, and a new caller with neither', async () => {
    const inHeader = await callerOf('', { 'mcp-session-id': sessionId });

    expect(inHeader).toMatch(/^anon:/);
    expect(await callerOf(`?sessionId=${encodeURIComponent(sessionId)}`)).toBe(inHeader);
    expect(await callerOf()).not.toBe(inHeader);
  });
});
