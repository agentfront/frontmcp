/**
 * Which failed calls count for a remote app's circuit breaker and health, and how a session the remote ended is replaced.
 *
 * The client connects over the real Streamable HTTP transport; only `fetch` is replaced, by a minimal MCP server.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { McpClientService } from '../mcp-client.service';
import type { McpClientServiceOptions, McpConnectRequest } from '../mcp-client.types';

type CallAnswer = (id: number | undefined, sessionId: string | null) => Response | Promise<Response>;

const served: CallAnswer = (id) => Response.json({ jsonrpc: '2.0', id, result: { content: [] } });
const status =
  (code: number): CallAnswer =>
  () =>
    new Response('no', { status: code });
const rpcError =
  (code: number, message: string): CallAnswer =>
  (id) =>
    Response.json({ jsonrpc: '2.0', id, error: { code, message } });

const noAnswer = () => new Promise<Response>(() => undefined);
const noConnection = async (): Promise<Response> => {
  throw new TypeError('fetch failed');
};

/**
 * An MCP server with sessions, which answers `tools/call` with `answer` and forgets the sessions in `ended`. Once
 * `down` is set, it answers every request with that.
 */
function fakeRemote() {
  const remote = {
    answer: served,
    ended: new Set<string>(),
    endedStatus: 404,
    opened: 0,
    calledOn: [] as string[],
    down: undefined as (() => Promise<Response>) | undefined,
  };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (remote.down) return remote.down();
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body)) as { id?: number; method: string };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const sessionId = new Headers(init.headers).get('mcp-session-id');
    if (sessionId && remote.ended.has(sessionId)) return new Response('unknown', { status: remote.endedStatus });
    if (message.method === 'tools/call') {
      remote.calledOn.push(sessionId ?? '');
      return remote.answer(message.id, sessionId);
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'crm', version: '1' },
      },
      'tools/list': { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] },
    };
    return Response.json(
      { jsonrpc: '2.0', id: message.id, result: results[message.method] ?? {} },
      message.method === 'initialize' ? { headers: { 'mcp-session-id': `session-${++remote.opened}` } } : undefined,
    );
  });
  return remote;
}

function connectRequest(overrides: Partial<McpConnectRequest> = {}): McpConnectRequest {
  return {
    appId: 'crm',
    name: 'crm',
    transportType: 'http',
    url: 'http://127.0.0.1:9/mcp',
    transportOptions: { retryAttempts: 0, fallbackToSSE: false },
    ...overrides,
  };
}

const ADA = { authInfo: { token: 'token-ada' } };
/** Past a check of the remote, and a reconnect of a service with `autoReconnectDelayMs: 0`. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('McpClientService: failures of a remote', () => {
  let service: McpClientService;

  function start(options: McpClientServiceOptions = {}) {
    service = new McpClientService(createMockLogger(), options);
    return service;
  }

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  /** A connected remote with a timeout of 50 ms, whose `tools/call` gets `answer`. */
  async function remoteWith(answer: CallAnswer, options: McpClientServiceOptions = { autoReconnectDelayMs: 0 }) {
    const remote = fakeRemote();
    const transportOptions = { retryAttempts: 0, fallbackToSSE: false, timeout: 50 };
    await start(options).connect(connectRequest({ transportOptions }));
    remote.answer = answer;
    return remote;
  }

  const failedCallsAtOnce = (count: number) =>
    Promise.allSettled(Array.from({ length: count }, () => service.callTool('crm', 'lookup', {})));

  async function failedCalls(count: number) {
    for (let call = 0; call < count; call++) await service.callTool('crm', 'lookup', {}).catch(() => undefined);
    await settled();
  }

  it.each([
    ['HTTP 401', status(401)],
    ['HTTP 403', status(403)],
    ['HTTP 429', status(429)],
    ['a JSON-RPC error', rpcError(-32602, 'transport must be one of road, rail')],
    ['a JSON-RPC internal error', rpcError(-32603, 'connection lost')],
  ])('does not count a call answered with %s', async (_kind, answer) => {
    const remote = await remoteWith(answer);

    await failedCalls(5);

    expect(service.getCircuitBreakerStatus('crm')).toMatchObject({ state: 'closed', failureCount: 0 });
    // 3 counted calls would have connected again
    expect(remote.opened).toBe(1);
  });

  it('opens the circuit after 5 calls in a row that end with HTTP 500', async () => {
    await remoteWith(status(500), { enableAutoReconnect: false });

    await failedCalls(5);

    expect(service.getCircuitBreakerStatus('crm')?.state).toBe('open');
  });

  it.each([
    ['runs past the timeout', noAnswer],
    ['loses its connection', noConnection],
  ])('does not count a call that %s while the remote answers the gateway', async (_kind, answer) => {
    const remote = await remoteWith(answer);

    await failedCalls(5);

    expect(service.getCircuitBreakerStatus('crm')).toMatchObject({ state: 'closed', failureCount: 0 });
    expect(remote.opened).toBe(1);
  });

  it.each([
    ['runs past the timeout', noAnswer],
    ['has no connection', noConnection],
  ])('counts a call that %s when the check of the gateway fails too', async (_kind, down) => {
    const remote = await remoteWith(served, { enableAutoReconnect: false, healthCheckOptions: { timeoutMs: 20 } });
    await settled();
    remote.down = down;

    await Promise.all(Array.from({ length: 5 }, () => failedCalls(1)));
    await settled();

    expect(service.getCircuitBreakerStatus('crm')?.state).toBe('open');
  });

  it('counts a call when the check fails with an error that has no message', async () => {
    const options = { enableAutoReconnect: false, healthCheckOptions: { timeoutMs: 20 } };
    const remote = await remoteWith(noAnswer, options);
    await settled();
    const { client } = service['connections'].get('crm') as unknown as { client: { listTools(): Promise<unknown> } };
    jest.spyOn(client, 'listTools').mockRejectedValue(new Error(''));

    await failedCalls(5);

    expect(service.getCircuitBreakerStatus('crm')?.state).toBe('open');
    expect(remote.opened).toBe(1);
  });

  it('leaves the circuit of a new connection closed when calls of the one before it failed', async () => {
    const options = { enableAutoReconnect: false, healthCheckOptions: { timeoutMs: 60 } };
    const remote = await remoteWith(served, options);
    await settled();
    remote.down = noAnswer;
    const failed = Promise.all(Array.from({ length: 5 }, () => failedCalls(1)));
    // The calls have run past their 50 ms, and the check of the gateway has not ended yet
    await new Promise((resolve) => setTimeout(resolve, 75));

    remote.down = undefined;
    await service.disconnect('crm');
    await service.connect(connectRequest());
    await failed;
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(service.getCircuitBreakerStatus('crm')).toMatchObject({ state: 'closed', failureCount: 0 });
  });

  it('counts every call without an answer when the gateway makes no checks', async () => {
    await remoteWith(noConnection, { enableAutoReconnect: false, enableHealthCheck: false });

    await failedCalls(5);

    expect(service.getCircuitBreakerStatus('crm')?.state).toBe('open');
  });

  it('does not count a call to a tool the remote does not list', async () => {
    fakeRemote();
    await start().connect(connectRequest());

    for (let call = 0; call < 5; call++) await service.callTool('crm', 'other', {}).catch(() => undefined);

    expect(service.getCircuitBreakerStatus('crm')).toMatchObject({ state: 'closed', failureCount: 0 });
  });

  it.each([404, 400])('opens a new session for a caller whose own the remote ended (HTTP %i)', async (endedStatus) => {
    const remote = fakeRemote();
    remote.endedStatus = endedStatus;
    await start().connect(connectRequest({ auth: { mode: 'forward' } }));
    await service.callTool('crm', 'lookup', {}, ADA);
    remote.ended.add(remote.calledOn[0]);

    await expect(service.callTool('crm', 'lookup', {}, ADA)).rejects.toThrow();
    await service.callTool('crm', 'lookup', {}, ADA);

    expect(remote.calledOn).toEqual(['session-2', 'session-3']);
  });

  it('replaces the shared session after 3 calls the remote answers with HTTP 404 because it ended it', async () => {
    const remote = fakeRemote();
    const reconnected = new Promise<void>((resolve) => {
      start({ autoReconnectDelayMs: 0 }).onConnectionChange((_appId, state) => {
        if (state === 'connected' && remote.opened === 2) resolve();
      });
    });
    await service.connect(connectRequest());
    // Connecting started a check: finished after the session ended, it would count as the first of the 3 failures
    await service['healthCheckManager'].getChecker('crm')?.check();
    remote.ended.add('session-1');

    for (let call = 0; call < 3; call++) {
      await service.callTool('crm', 'lookup', {}).catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await reconnected;
    await service.callTool('crm', 'lookup', {});

    expect(remote.calledOn).toEqual(['session-2']);
  });

  it('keeps the shared session when the remote answers only the calls with HTTP 404', async () => {
    const remote = fakeRemote();
    await start({ autoReconnectDelayMs: 0 }).connect(connectRequest());
    remote.answer = status(404);

    for (let call = 0; call < 5; call++) {
      await service.callTool('crm', 'lookup', {}).catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await settled();

    expect(remote.opened).toBe(1);
  });

  it('counts a call that started before the checks of its connection did', async () => {
    const remote = fakeRemote();
    remote.answer = status(500);
    start({ enableAutoReconnect: false });
    const discover = service['discoverCapabilities'].bind(service);
    let running: Promise<unknown> | undefined;
    jest.spyOn(service as never, 'discoverCapabilities').mockImplementationOnce((async (appId: string) => {
      await discover(appId);
      running = failedCallsAtOnce(1);
    }) as never);

    await service.connect(connectRequest());
    await running;
    await settled();

    expect(service.getCircuitBreakerStatus('crm')).toMatchObject({ failureCount: 1 });
  });

  it('counts the calls that were running when the connection was replaced for the one they were made on', async () => {
    const remote = await remoteWith(noAnswer, { enableAutoReconnect: false });
    const running = failedCallsAtOnce(5);
    await settled();
    remote.answer = served;
    await service.reconnect('crm');
    await running;
    await settled();

    expect(service.getCircuitBreakerStatus('crm')).toMatchObject({ state: 'closed', failureCount: 0 });
    await expect(service.callTool('crm', 'lookup', {})).resolves.toEqual({ content: [] });
  });

  it("does not reconnect the shared connection when a caller's own is lost", async () => {
    const remote = fakeRemote();
    await start({ autoReconnectDelayMs: 0 }).connect(connectRequest({ auth: { mode: 'forward' } }));
    await service.callTool('crm', 'lookup', {}, ADA);
    remote.answer = () => {
      throw new Error('ECONNRESET');
    };
    await service.callTool('crm', 'lookup', {}, ADA).catch(() => undefined);
    remote.answer = served;
    await settled();
    await service.callTool('crm', 'lookup', {}, ADA);

    // The shared session, and the two of the caller
    expect(remote.opened).toBe(3);
    expect(remote.calledOn).toEqual(['session-2', 'session-2', 'session-3']);
  });

  it('is tried again after a pause that doubles up to a longest one, for as long as it is away', async () => {
    const remote = fakeRemote();
    const logger = createMockLogger();
    service = new McpClientService(logger, { autoReconnectDelayMs: 4, maxAutoReconnectAttempts: 3 });
    await service.connect(connectRequest());
    remote.down = () => Promise.reject(new Error('Connection lost'));
    await service.callTool('crm', 'lookup', {}).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const lines = jest.mocked(logger.info).mock.calls.map(([line]) => line);
    const pauses = lines.flatMap((line) => /auto-reconnect for crm in (\d+)ms/.exec(line)?.[1] ?? []);
    expect(pauses.slice(0, 5)).toEqual(['4', '8', '16', '16', '16']);
    const warnings = jest.mocked(logger.warn).mock.calls.map(([line]) => line);
    expect(warnings.filter((line) => line.includes('is still away after 3'))).toHaveLength(1);

    remote.down = undefined;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await service.callTool('crm', 'lookup', {})).toEqual({ content: [] });
  });
});
