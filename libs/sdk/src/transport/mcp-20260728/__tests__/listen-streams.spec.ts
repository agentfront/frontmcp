/** How many `subscriptions/listen` streams one caller holds open, and when a stream stops counting. */
import 'reflect-metadata';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  TEST_CLIENT_INFO,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { countListenStream, MAX_LISTEN_STREAMS } from '../listen-streams';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return 'pong';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

describe('countListenStream()', () => {
  it('counts the streams of each caller on each server', () => {
    const server = {};
    for (let open = 0; open < MAX_LISTEN_STREAMS; open++) expect(countListenStream(server, 'dana')).toBeDefined();

    expect(countListenStream(server, 'dana')).toBeUndefined();
    expect(countListenStream(server, 'omar')).toBeDefined();
    expect(countListenStream({}, 'dana')).toBeDefined();
  });

  it('makes room for one stream when one ends, however often its end is told', () => {
    const server = {};
    const ends = Array.from({ length: MAX_LISTEN_STREAMS }, () => countListenStream(server, 'dana'));
    ends[0]?.();
    ends[0]?.();

    expect(countListenStream(server, 'dana')).toBeDefined();
    expect(countListenStream(server, 'dana')).toBeUndefined();
  });
});

const MAX_SESSIONS = 20;

describe('subscriptions/listen at the most streams a caller holds', () => {
  let server: TestFetchServer;
  let ada: string;
  let omar: string;

  beforeAll(async () => {
    const { issuer, jwks, sign } = await createTestJwtIssuer('http://127.0.0.1:5556');
    server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: {
        mode: 'transparent',
        provider: issuer,
        providerConfig: { jwks },
        expectedAudience: 'desk',
        allowAnonymous: true,
      },
      transport: { sessions: { maxSessions: MAX_SESSIONS } },
    } as unknown as FrontMcpConfigInput);
    [ada, omar] = await Promise.all(['ada', 'omar'].map((user) => sign({ aud: 'desk' }, user)));
  });

  afterAll(() => disposeServers([server]));

  const listen = (id: number, token?: string, address = '192.0.2.10') =>
    server.handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': 'subscriptions/listen',
          ...(token && { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'subscriptions/listen',
          params: {
            notifications: { toolsListChanged: true },
            _meta: {
              [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
              [MCP_20260728_META.clientInfo]: TEST_CLIENT_INFO,
              [MCP_20260728_META.clientCapabilities]: {},
            },
          },
        }),
      }),
      { remoteAddr: { hostname: address } },
    );

  it('answers 429 with a JSON-RPC error, and opens one again once a stream has ended', async () => {
    const open: Response[] = [];
    for (let id = 0; id < MAX_LISTEN_STREAMS; id++) open.push(await listen(id, ada));
    expect(open.every(({ status }) => status === 200)).toBe(true);

    const refused = await listen(1_000, ada);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1_000,
      error: { message: 'subscriptions/listen stream quota exceeded', data: { code: 'QUOTA_EXCEEDED' } },
    });

    await open.pop()?.body?.cancel();
    const next = await listen(1_001, ada);
    expect(next.status).toBe(200);
    await Promise.all([...open, next].map(({ body }) => body?.cancel()));
  }, 60_000);

  it('counts each user apart, and without a user each address, which holds as many as the server holds sessions', async () => {
    const open: Response[] = [];
    for (let id = 0; id < MAX_LISTEN_STREAMS; id++) open.push(await listen(id, ada));
    for (let id = 0; id < MAX_SESSIONS; id++) open.push(await listen(id));
    expect(open.every(({ status }) => status === 200)).toBe(true);
    expect([(await listen(2_000, ada)).status, (await listen(2_001)).status]).toEqual([429, 429]);

    const others = [await listen(2_002, omar), await listen(2_003, undefined, '192.0.2.20')];
    expect(others.map(({ status }) => status)).toEqual([200, 200]);
    await Promise.all([...open, ...others].map(({ body }) => body?.cancel()));
  }, 60_000);
});
