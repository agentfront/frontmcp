/**
 * `remoteAuth` `forward` or `mapped` over the stateful MCP protocol: one upstream session carries every caller. The
 * client says so once per remote app when it connects.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { McpClientService } from '../mcp-client.service';
import type { McpConnectRequest, McpRemoteAuthConfig } from '../mcp-client.types';

const NOTE = 'one upstream session (one Mcp-Session-Id) carries the calls of every caller';

function fakeStatefulServer(): void {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body)) as { id?: number; method: string };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'u', version: '1' },
      },
      'tools/list': { tools: [] },
    };
    const result = results[message.method] ?? { resources: [], resourceTemplates: [], prompts: [] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'upstream-session-1' },
    });
  });
}

function connectRequest(appId: string, auth?: McpRemoteAuthConfig): McpConnectRequest {
  return { appId, name: appId, transportType: 'http', url: `http://${appId}.test/mcp`, ...(auth && { auth }) };
}

describe('McpClientService — one upstream session for every caller', () => {
  let service: McpClientService;
  let logger: ReturnType<typeof createMockLogger>;

  const notes = () =>
    (logger.warn as jest.Mock).mock.calls.map(([message]) => String(message)).filter((m) => m.includes(NOTE));

  beforeEach(() => {
    logger = createMockLogger();
    service = new McpClientService(logger, { enableHealthCheck: false, enableAutoReconnect: false });
    fakeStatefulServer();
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  it.each<[string, McpRemoteAuthConfig]>([
    ['forward', { mode: 'forward' }],
    ['mapped', { mode: 'mapped', mapper: () => ({ type: 'bearer', value: 'mapped-token' }) }],
  ])("warns for remoteAuth '%s', naming the app and the mode", async (mode, auth) => {
    await service.connect(connectRequest('crm', auth));

    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain(`Remote app crm uses remoteAuth '${mode}'`);
  });

  it('warns once per app, also after it reconnects', async () => {
    await service.connect(connectRequest('crm', { mode: 'forward' }));
    await service.disconnect('crm');
    await service.connect(connectRequest('crm', { mode: 'forward' }));

    expect(notes()).toHaveLength(1);
  });

  it.each<[string, McpRemoteAuthConfig | undefined]>([
    ['static credentials', { mode: 'static', credentials: { type: 'bearer', value: 'static-token' } }],
    ['no remoteAuth', undefined],
  ])('stays quiet with %s', async (_label, auth) => {
    await service.connect(connectRequest('crm', auth));

    expect(notes()).toEqual([]);
  });
});
