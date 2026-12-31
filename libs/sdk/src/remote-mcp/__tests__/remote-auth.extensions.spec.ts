/** A remote is told of a sign-in extension only when its `remoteAuth` uses it. */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { McpClientService } from '../mcp-client.service';
import type { McpRemoteAuthConfig } from '../mcp-client.types';

const json = (body: unknown) => Response.json(body);
/** The client capabilities of each `initialize`, and of each request on 2026-07-28. */
const told: unknown[] = [];
let service: McpClientService;

beforeEach(() => {
  told.length = 0;
  service = new McpClientService(createMockLogger(), { enableHealthCheck: false });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 404 });
    if (String(init.body).startsWith('grant_type')) return json({ access_token: 'token', token_type: 'Bearer' });
    const { id, method, params } = JSON.parse(String(init.body)) as {
      id?: number;
      method: string;
      params?: Record<string, never>;
    };
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === 'initialize') told.push(params?.['capabilities']);
    if (method === 'server/discover') told.push(params?.['_meta']['io.modelcontextprotocol/clientCapabilities']);
    const capabilities = { tools: {} };
    const result = {
      initialize: { protocolVersion: '2025-06-18', capabilities, serverInfo: { name: 'remote', version: '1' } },
      'server/discover': { supportedVersions: ['2026-07-28'], capabilities },
      'tools/list': { tools: [] },
    }[method];
    return json({ jsonrpc: '2.0', id, result: result ?? {} });
  });
});

afterEach(async () => {
  await service.dispose();
  jest.restoreAllMocks();
});

const machine = { extensions: { 'io.modelcontextprotocol/oauth-client-credentials': {} } };
const credentials = { clientId: 'gateway', clientSecret: 'secret', tokenUrl: 'https://as.example/token' };

describe.each(['legacy', '2026-07-28'] as const)('what a remote on protocol %s is told', (protocolVersion) => {
  it.each<[string, McpRemoteAuthConfig | undefined, unknown]>([
    ['nothing without remoteAuth', undefined, {}],
    ['nothing with static credentials', { mode: 'static', credentials: { type: 'bearer', value: 'token' } }, {}],
    ['nothing with a forwarded token', { mode: 'forward' }, {}],
    ['nothing with oauth that has no client', { mode: 'oauth' }, {}],
    ['the client credentials extension with oauth', { mode: 'oauth', ...credentials }, machine],
  ])('is %s', async (_case, auth, capabilities) => {
    await service.connect({
      appId: 'remote',
      name: 'remote',
      transportType: 'http',
      url: 'https://remote.example/mcp',
      transportOptions: { fallbackToSSE: false, protocolVersion },
      auth,
      client: { tasks: false },
    });
    expect(told).toEqual([capabilities]);
  });
});
