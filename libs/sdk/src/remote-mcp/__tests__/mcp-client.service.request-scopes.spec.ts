/** Each connection to a remote owns a store of its calls' headers, and gives it up when the connection ends. */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { RemoteConnectionError } from '../../errors';
import { McpClientService } from '../mcp-client.service';
import type { McpConnectRequest } from '../mcp-client.types';
import type { RemoteRequestScopes } from '../remote-request-headers';

const opened: RemoteRequestScopes[] = [];

jest.mock('../remote-request-headers', () => {
  const actual = jest.requireActual<typeof import('../remote-request-headers')>('../remote-request-headers');
  return {
    ...actual,
    createRemoteRequestScopes: () => {
      const scopes = actual.createRemoteRequestScopes();
      jest.spyOn(scopes, 'unregister');
      opened.push(scopes);
      return scopes;
    },
  };
});

/** Whether each store opened so far was given up. */
const givenUp = () => opened.map((scopes) => jest.mocked(scopes.unregister).mock.calls.length > 0);

/** A remote that refuses `initialize` to a caller whose token is `refused`. */
function fakeRemote() {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body)) as { id?: number; method: string };
    if (new Headers(init.headers).get('authorization') === 'Bearer refused') {
      return new Response('refused', { status: 401 });
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'upstream', version: '1' },
      },
      'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'ok' }] },
      'resources/list': { resources: [] },
      'resources/templates/list': { resourceTemplates: [] },
      'prompts/list': { prompts: [] },
    };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: results[message.method] ?? {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

function connectRequest(overrides: Partial<McpConnectRequest> = {}): McpConnectRequest {
  return {
    appId: 'upstream',
    name: 'upstream',
    transportType: 'http',
    url: 'http://remote.test/mcp',
    transportOptions: { fallbackToSSE: false, retryAttempts: 0 },
    ...overrides,
  };
}

describe('the header stores of remote connections', () => {
  let service: McpClientService;

  beforeEach(() => {
    opened.length = 0;
    fakeRemote();
    service = new McpClientService(createMockLogger(), { enableHealthCheck: false, enableAutoReconnect: false });
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  it('are given up when the remote disconnects', async () => {
    await service.connect(connectRequest());
    expect(givenUp()).toEqual([false]);

    await service.disconnect('upstream');
    expect(givenUp()).toEqual([true]);
  });

  it('are given up when connecting fails', async () => {
    const refused = connectRequest({
      transportOptions: { fallbackToSSE: false, headers: { authorization: 'Bearer refused' } },
    });

    await expect(service.connect(refused)).rejects.toThrow(RemoteConnectionError);
    expect(givenUp()).toEqual([true]);
  });

  it('are given up when a new connection replaces a lost one', async () => {
    const lost = await service.connect(connectRequest());
    lost.status = 'error';

    await service.connect(connectRequest());
    expect(givenUp()).toEqual([true, false]);
  });

  it("of a caller's own session are given up when it closes, or could not be opened", async () => {
    await service.connect(connectRequest({ auth: { mode: 'forward' } }));
    const callAs = (token: string) =>
      service.callTool('upstream', 'echo', {}, { authInfo: { token, clientId: token, scopes: [] } });

    await callAs('reader');
    await expect(callAs('refused')).rejects.toThrow();
    expect(givenUp()).toEqual([false, false, true]);

    await service.disconnect('upstream');
    expect(givenUp()).toEqual([true, true, true]);
  });
});
