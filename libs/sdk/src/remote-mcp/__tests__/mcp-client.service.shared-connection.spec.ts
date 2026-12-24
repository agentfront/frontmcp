/**
 * The connection to a remote is every caller's: it is opened, refreshed, checked and opened again outside the request
 * whose call opens it or finds it broken. The call itself is sent in its caller's request.
 */
import { createRequestStore } from '@frontmcp/utils';

import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import { McpClientService } from '../mcp-client.service';
import type { McpClientServiceOptions } from '../mcp-client.types';

/** Which request code runs in; `undefined` outside every request. */
const request = createRequestStore<string>();

/** Each message the remote got, with the request it was sent in. */
const sent: Array<{ method: string; from?: string }> = [];
/** Whether calls to the remote lose the connection. */
let broken = false;

function fakeRemote(): void {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body)) as { id?: number; method: string };
    sent.push({ method: message.method, from: request.getStore() });
    if (broken && message.method === 'tools/call') throw new Error('connection lost');
    if (message.id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'upstream', version: '1' },
      },
      'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'ok' }] },
    };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: results[message.method] ?? {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

const sentIn = (method: string) => sent.filter((message) => message.method === method).map(({ from }) => from);

describe('the connection to a remote that callers share', () => {
  let service: McpClientService;

  beforeEach(() => {
    sent.length = 0;
    broken = false;
    fakeRemote();
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  function open(options: McpClientServiceOptions, refreshInterval = 0) {
    service = new McpClientService(createMockLogger(), {
      enableHealthCheck: false,
      enableRetry: false,
      autoReconnectDelayMs: 5,
      ...options,
    });
    return service.connect({
      appId: 'upstream',
      name: 'upstream',
      transportType: 'http',
      url: 'http://remote.test/mcp',
      transportOptions: { fallbackToSSE: false, retryAttempts: 0 },
      refreshInterval,
    });
  }

  it('is opened, refreshed and checked outside the request that opens it', async () => {
    await request.run('ada', async () => {
      await open({ enableHealthCheck: true, healthCheckOptions: { intervalMs: 10 } }, 10);
      await service.callTool('upstream', 'echo', {});
    });
    // The first list is the connection's own; the others are refreshes and health checks
    await waitFor(() => sentIn('tools/list').length >= 5, { interval: 5 });

    expect(sentIn('initialize')).toEqual([undefined]);
    expect(new Set(sentIn('tools/list'))).toEqual(new Set([undefined]));
    expect(sentIn('tools/call')).toEqual(['ada']);
  });

  it('is opened again, and refreshed after that, outside the request whose call found it broken', async () => {
    await open({}, 10);
    sent.length = 0;
    broken = true;
    await expect(request.run('ada', () => service.callTool('upstream', 'echo', {}))).rejects.toThrow(
      'Remote tool "echo" on "upstream" failed',
    );
    broken = false;

    await waitFor(() => sentIn('initialize').length === 1 && sentIn('tools/list').length >= 3, { interval: 5 });

    expect(sentIn('tools/call')).toEqual(['ada']);
    expect(sentIn('initialize')).toEqual([undefined]);
    expect(new Set(sentIn('tools/list'))).toEqual(new Set([undefined]));
  });

  it('is checked outside the request whose call could not reach the remote', async () => {
    await open({ enableHealthCheck: true, healthCheckOptions: { intervalMs: 60_000 }, enableAutoReconnect: false });
    await waitFor(() => sentIn('tools/list').length === 2, { interval: 5 });
    sent.length = 0;
    broken = true;
    await expect(request.run('request', () => service.callTool('upstream', 'echo', {}))).rejects.toThrow();

    await waitFor(() => sentIn('tools/list').length === 1, { interval: 5 });

    expect(sentIn('tools/list')).toEqual([undefined]);
  });

  it('is opened again, and refreshed after that, outside the request that asks for it', async () => {
    await open({}, 10);
    sent.length = 0;
    await request.run('ada', async () => {
      await service.reconnect('upstream');
      await service.callTool('upstream', 'echo', {});
    });

    await waitFor(() => sentIn('tools/list').length >= 3, { interval: 5 });

    expect(sentIn('initialize')).toEqual([undefined]);
    expect(new Set(sentIn('tools/list'))).toEqual(new Set([undefined]));
    expect(sentIn('tools/call')).toEqual(['ada']);
  });

  it('tells its listeners of a lost connection outside the request whose call found it broken', async () => {
    await open({});
    const told: Array<[string, string | undefined]> = [];
    service.onConnectionChange((_appId, status) => told.push([status, request.getStore()]));
    broken = true;
    await expect(request.run('ada', () => service.callTool('upstream', 'echo', {}))).rejects.toThrow(
      'Remote tool "echo" on "upstream" failed',
    );
    broken = false;

    await waitFor(() => told.some(([status]) => status === 'connected'), { interval: 5 });

    expect(told).toEqual([
      ['disconnected', undefined],
      ['connecting', undefined],
      ['connected', undefined],
    ]);
  });
});
