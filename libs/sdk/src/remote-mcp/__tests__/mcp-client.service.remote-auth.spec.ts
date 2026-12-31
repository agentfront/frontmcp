/**
 * `remoteAuth` and the per-app retry options reach the wire (#766).
 *
 * The client connects over the real Streamable HTTP transport; only `fetch` is
 * replaced, by a minimal MCP server that records each request's headers.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { RemoteAuthError } from '../../errors';
import { McpClientService } from '../mcp-client.service';
import type { McpConnectRequest } from '../mcp-client.types';

interface RecordedRequest {
  method: string;
  authorization: string | null;
  apiKey: string | null;
  sessionId: string | null;
}

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(payload)}.`;
}

function fakeMcpServer(
  options: {
    failCallsBeforeSuccess?: number;
    failWithStatus?: number;
    retryAfter?: string;
    hang?: boolean;
    failMethod?: string;
    annotations?: Record<string, boolean>;
  } = {},
) {
  const requests: RecordedRequest[] = [];
  let failuresLeft = options.failCallsBeforeSuccess ?? 0;
  let sessionsOpened = 0;
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const headers = new Headers(init?.headers);
    const recorded = {
      authorization: headers.get('authorization'),
      apiKey: headers.get('x-api-key'),
      sessionId: headers.get('mcp-session-id'),
    };
    if (init?.method === 'DELETE') requests.push({ method: 'DELETE', ...recorded });
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body)) as { id?: number; method: string };
    requests.push({ method: message.method, ...recorded });
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === (options.failMethod ?? 'tools/call') && failuresLeft-- > 0) {
      if (options.hang) return new Promise<Response>(() => undefined);
      if (options.failWithStatus) {
        const headers = options.retryAfter ? { 'retry-after': options.retryAfter } : undefined;
        return new Response('boom', { status: options.failWithStatus, headers });
      }
      throw new Error('fetch failed: ECONNRESET');
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, prompts: {}, resources: {} },
        serverInfo: { name: 'u', version: '1' },
      },
      'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' }, annotations: options.annotations }] },
      'tools/call': { content: [{ type: 'text', text: 'ok' }] },
      'prompts/list': { prompts: [{ name: 'greet' }] },
      'prompts/get': { messages: [] },
      'resources/read': { contents: [] },
    };
    const result = results[message.method] ?? { resources: [], resourceTemplates: [], prompts: [] };
    const sessionId = message.method === 'initialize' ? `session-${++sessionsOpened}` : recorded.sessionId;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json', ...(sessionId && { 'mcp-session-id': sessionId }) },
    });
  });
  return { requests, fetchMock };
}

const ADA = { authInfo: { token: 'token-ada' } };

function connectRequest(overrides: Partial<McpConnectRequest>): McpConnectRequest {
  return { appId: 'upstream', name: 'upstream', transportType: 'http', url: 'http://remote.test/mcp', ...overrides };
}

describe('McpClientService — remoteAuth and retries', () => {
  let service: McpClientService;

  beforeEach(() => {
    service = new McpClientService(createMockLogger(), { enableHealthCheck: false, enableAutoReconnect: false });
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  it('does not follow a redirect while credentials ride along', async () => {
    const { fetchMock } = fakeMcpServer();

    await service.connect(
      connectRequest({ auth: { mode: 'static', credentials: { type: 'bearer', value: 'static-token' } } }),
    );
    await service.callTool('upstream', 'echo', {});

    const credentialedCalls = fetchMock.mock.calls.filter(([, init]) =>
      new Headers(init?.headers).has('authorization'),
    );
    expect(credentialedCalls.length).toBeGreaterThan(0);
    for (const [, init] of credentialedCalls) expect(init?.redirect).toBe('manual');
  });

  it('follows a redirect only within the remote origin, so credentials never leave it', async () => {
    const { fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/moved') return new Response(null, { status: 307, headers: { location: '/mcp' } });
      if (url.pathname === '/elsewhere') {
        return new Response(null, { status: 307, headers: { location: 'http://other.test/mcp' } });
      }
      if (url.host !== 'remote.test') return new Response(null, { status: 500 });
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    const staticAuth = { mode: 'static' as const, credentials: { type: 'bearer' as const, value: 'static-token' } };

    await service.connect(connectRequest({ url: 'http://remote.test/moved', auth: staticAuth }));
    await expect(service.callTool('upstream', 'echo', {})).resolves.toEqual(expect.objectContaining({}));

    await expect(
      service.connect(
        connectRequest({
          appId: 'redirected',
          url: 'http://remote.test/elsewhere',
          auth: staticAuth,
          transportOptions: { fallbackToSSE: false },
        }),
      ),
    ).rejects.toThrow('Redirect to http://other.test not followed');
    const hosts = fetchMock.mock.calls.map(
      ([input]) => new URL(input instanceof Request ? input.url : String(input)).host,
    );
    expect(hosts).not.toContain('other.test');
  });

  it('sends static credentials and transportOptions.headers with every request', async () => {
    const { requests } = fakeMcpServer();

    await service.connect(
      connectRequest({
        transportOptions: { headers: { 'x-api-key': 'team-a' } },
        auth: { mode: 'static', credentials: { type: 'bearer', value: 'static-token' } },
      }),
    );
    await service.callTool('upstream', 'echo', {});

    expect(requests.length).toBeGreaterThan(2);
    for (const request of requests) {
      expect(request).toEqual(expect.objectContaining({ authorization: 'Bearer static-token', apiKey: 'team-a' }));
    }
  });

  it.each(['', '  '])('does not connect with the static credential "%s"', async (value) => {
    const { fetchMock } = fakeMcpServer();
    const connecting = service.connect(
      connectRequest({ auth: { mode: 'static', credentials: { type: 'apiKey', value } } }),
    );

    await expect(connecting).rejects.toThrow('the value of its remoteAuth credentials is empty or blank');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the caller's token on its own session only", async () => {
    const { requests } = fakeMcpServer();
    await service.connect(connectRequest({ auth: { mode: 'forward' } }));
    const connectRequests = requests.length;

    await service.callTool('upstream', 'echo', {}, { authInfo: { token: 'user-token' } });

    const ownSession = requests.slice(connectRequests);
    expect(ownSession.map((request) => request.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
    ]);
    expect(ownSession.map((request) => request.authorization)).toEqual(ownSession.map(() => 'Bearer user-token'));
    expect(requests.slice(0, connectRequests).map((request) => request.authorization)).toEqual(
      requests.slice(0, connectRequests).map(() => null),
    );
  });

  it.each([
    ['forward', { mode: 'forward' as const }, (caller: string) => ({ authInfo: { token: `token-${caller}` } })],
    [
      'mapped',
      {
        mode: 'mapped' as const,
        mapper: (authInfo?: { clientId: string }) => ({ type: 'apiKey' as const, value: `key-${authInfo?.clientId}` }),
      },
      (caller: string) => ({ authInfo: { clientId: caller } }),
    ],
  ])('in %s mode, gives each caller an upstream session of its own and keeps it', async (_mode, auth, callerOf) => {
    const { requests } = fakeMcpServer();
    await service.connect(connectRequest({ auth: auth as McpConnectRequest['auth'] }));
    const sharedSession = requests[0].sessionId ?? requests.find((request) => request.sessionId)?.sessionId;

    await service.callTool('upstream', 'echo', {}, callerOf('ada'));
    await service.callTool('upstream', 'echo', {}, callerOf('bob'));
    await service.callTool('upstream', 'echo', {}, callerOf('ada'));

    const calls = requests.filter((request) => request.method === 'tools/call').map((request) => request.sessionId);
    expect(calls[0]).toEqual(calls[2]);
    expect(new Set([calls[0], calls[1], sharedSession]).size).toBe(3);
    expect(requests.filter((request) => request.method === 'initialize')).toHaveLength(3);
  });

  it('closes the least recently used caller session past remoteAuth.maxSessions', async () => {
    const { requests } = fakeMcpServer();
    await service.connect(connectRequest({ auth: { mode: 'forward', maxSessions: 2 } }));
    const caller = (name: string) => ({ authInfo: { token: `token-${name}` } });

    await service.callTool('upstream', 'echo', {}, caller('ada'));
    await service.callTool('upstream', 'echo', {}, caller('bob'));
    await service.callTool('upstream', 'echo', {}, caller('ada'));
    await service.callTool('upstream', 'echo', {}, caller('cy'));
    await new Promise((resolve) => setImmediate(resolve));

    const sessionOf = (token: string) =>
      requests.find((request) => request.method === 'tools/call' && request.authorization === `Bearer ${token}`)
        ?.sessionId;
    const ended = requests.filter((request) => request.method === 'DELETE');
    expect(ended).toEqual([
      expect.objectContaining({ sessionId: sessionOf('token-bob'), authorization: 'Bearer token-bob' }),
    ]);
    await service.callTool('upstream', 'echo', {}, caller('ada'));
    expect(requests.filter((request) => request.method === 'initialize')).toHaveLength(4);
  });

  it('keeps a session with a call in flight past remoteAuth.maxSessions, and trims idle ones to the cap', async () => {
    const { requests, fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    let finishAda: () => void = () => undefined;
    const adaFinished = new Promise<void>((resolve) => (finishAda = resolve));
    fetchMock.mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      const isAdaCall =
        String(init?.body).includes('"tools/call"') && headers.get('authorization') === 'Bearer token-ada';
      if (isAdaCall) await adaFinished;
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    await service.connect(connectRequest({ auth: { mode: 'forward', maxSessions: 1 } }));
    const ended = () => requests.filter((request) => request.method === 'DELETE').map((r) => r.authorization);

    const adaCall = service.callTool('upstream', 'echo', {}, ADA);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service.callTool('upstream', 'echo', {}, { authInfo: { token: 'token-bob' } });
    await new Promise((resolve) => setImmediate(resolve));

    expect(ended()).toEqual(['Bearer token-bob']);
    finishAda();
    await expect(adaCall).resolves.toEqual(expect.objectContaining({ content: [{ type: 'text', text: 'ok' }] }));
    await service.callTool('upstream', 'echo', {}, ADA);
    expect(requests.filter((request) => request.method === 'initialize' && request.authorization)).toHaveLength(2);
  });

  it('keeps the session of a call that ran past its timeout until its request ends', async () => {
    const { requests, fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    let finishAda: () => void = () => undefined;
    const adaFinished = new Promise<void>((resolve) => (finishAda = resolve));
    fetchMock.mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      const isAdaCall =
        String(init?.body).includes('"tools/call"') && headers.get('authorization') === 'Bearer token-ada';
      if (isAdaCall) await adaFinished;
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    await service.connect(
      connectRequest({
        auth: { mode: 'forward', maxSessions: 1 },
        transportOptions: { timeout: 50, retryAttempts: 0 },
      }),
    );
    const ended = () => requests.filter((request) => request.method === 'DELETE').map((r) => r.authorization);

    await expect(service.callTool('upstream', 'echo', {}, ADA)).rejects.toThrow(/timed out/);
    await service.callTool('upstream', 'echo', {}, { authInfo: { token: 'token-bob' } });
    await new Promise((resolve) => setImmediate(resolve));

    expect(ended()).toEqual(['Bearer token-bob']);
    finishAda();
  });

  it('keeps one session for a caller whose headers arrive in another order', async () => {
    const { requests } = fakeMcpServer();
    await service.connect(connectRequest({ auth: { mode: 'forward' } }));

    await service.callTool('upstream', 'echo', {}, { ...ADA, headers: { 'x-a': '1', 'x-b': '2' } });
    await service.callTool('upstream', 'echo', {}, { ...ADA, headers: { 'x-b': '2', 'x-a': '1' } });

    expect(requests.filter((request) => request.method === 'initialize' && request.authorization)).toHaveLength(1);
  });

  it('awaits on disconnect the close of a session the cap let go', async () => {
    const { fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    let releaseAdaEnd: () => void = () => undefined;
    const adaEndReleased = new Promise<void>((resolve) => (releaseAdaEnd = resolve));
    fetchMock.mockImplementation(async (input, init) => {
      const ending = init?.method === 'DELETE' && new Headers(init.headers).get('authorization') === 'Bearer token-ada';
      if (ending) await adaEndReleased;
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    await service.connect(connectRequest({ auth: { mode: 'forward', maxSessions: 1 } }));
    await service.callTool('upstream', 'echo', {}, ADA);
    await service.callTool('upstream', 'echo', {}, { authInfo: { token: 'token-bob' } });

    let disconnected = false;
    const disconnecting = service.disconnect('upstream').then(() => (disconnected = true));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(disconnected).toBe(false);
    releaseAdaEnd();
    await disconnecting;
    expect(disconnected).toBe(true);
  });

  it('opens one session for concurrent calls of one caller, and reuses it for the next burst', async () => {
    const { requests } = fakeMcpServer();
    await service.connect(connectRequest({ auth: { mode: 'forward' } }));
    const ada = { authInfo: { token: 'token-ada' } };

    await Promise.all([service.callTool('upstream', 'echo', {}, ada), service.callTool('upstream', 'echo', {}, ada)]);
    await Promise.all([1, 2, 3].map(() => service.callTool('upstream', 'echo', {}, ada)));

    const opened = requests.filter((request) => request.method === 'initialize' && request.authorization);
    expect(opened).toHaveLength(1);
    expect(requests.filter((request) => request.method === 'DELETE')).toEqual([]);
  });

  it('lets the next call open a session after an open that failed', async () => {
    const { requests, fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    let refuseOpen = true;
    fetchMock.mockImplementation(async (input, init) => {
      const isOpen = init?.method === 'POST' && String(init.body).includes('"initialize"');
      if (isOpen && new Headers(init?.headers).has('authorization') && refuseOpen) {
        refuseOpen = false;
        throw new Error('fetch failed: ECONNREFUSED');
      }
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    await service.connect(
      connectRequest({ auth: { mode: 'forward' }, transportOptions: { fallbackToSSE: false, retryAttempts: 0 } }),
    );
    const ada = { authInfo: { token: 'token-ada' } };

    const first = await Promise.allSettled([
      service.callTool('upstream', 'echo', {}, ada),
      service.callTool('upstream', 'echo', {}, ada),
    ]);
    await service.callTool('upstream', 'echo', {}, ada);

    expect(first.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
  });

  it.each([
    ['readResource', 'resources/read', (s: McpClientService) => s.readResource('upstream', 'res://x', ADA)],
    ['getPrompt', 'prompts/get', (s: McpClientService) => s.getPrompt('upstream', 'greet', {}, ADA)],
  ])('%s opens a new session for the caller after a connection error', async (_name, method, run) => {
    const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 1, failMethod: method });
    await service.connect(connectRequest({ auth: { mode: 'forward' } }));

    await expect(run(service)).rejects.toThrow();
    await run(service);

    const sessions = requests.filter((request) => request.method === method).map((request) => request.sessionId);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).not.toEqual(sessions[1]);
  });

  it('closes a session that lost its connection only after its other calls end', async () => {
    const { requests, fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    let finishHeld: () => void = () => undefined;
    const heldFinished = new Promise<void>((resolve) => (finishHeld = resolve));
    let toolCalls = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(init?.body).includes('"tools/call"')) {
        toolCalls++;
        if (toolCalls === 1) await heldFinished;
        if (toolCalls === 2) throw new Error('fetch failed: ECONNRESET');
      }
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    await service.connect(connectRequest({ auth: { mode: 'forward' }, transportOptions: { retryAttempts: 0 } }));
    const ended = () => requests.filter((request) => request.method === 'DELETE');

    const held = service.callTool('upstream', 'echo', {}, ADA);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(service.callTool('upstream', 'echo', {}, ADA)).rejects.toThrow();
    await service.callTool('upstream', 'echo', {}, ADA);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(ended()).toEqual([]);
    finishHeld();
    await expect(held).resolves.toEqual(expect.objectContaining({ content: [{ type: 'text', text: 'ok' }] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ended()).toHaveLength(1);
  });

  it('closes a caller session at a deadline when the remote never answers its end request', async () => {
    const { fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE') return new Promise<Response>(() => undefined);
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    await service.connect(connectRequest({ auth: { mode: 'forward' }, transportOptions: { timeout: 50 } }));
    await service.callTool('upstream', 'echo', {}, ADA);

    const started = Date.now();
    await service.disconnect('upstream');

    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('refuses a caller session while the remote disconnects, so none outlives it', async () => {
    const { requests, fetchMock } = fakeMcpServer();
    const serveMcp = fetchMock.getMockImplementation();
    let releaseDeletes: () => void = () => undefined;
    const deletesReleased = new Promise<void>((resolve) => (releaseDeletes = resolve));
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE') await deletesReleased;
      return serveMcp ? serveMcp(input, init) : new Response(null, { status: 500 });
    });
    await service.connect(connectRequest({ auth: { mode: 'forward' }, transportOptions: { retryAttempts: 0 } }));
    await service.callTool('upstream', 'echo', {}, ADA);

    const disconnecting = service.disconnect('upstream');
    await new Promise((resolve) => setImmediate(resolve));
    const late = await service.callTool('upstream', 'echo', {}, { authInfo: { token: 'token-bob' } }).then(
      () => undefined,
      (error: unknown) => error,
    );
    releaseDeletes();
    await disconnecting;

    expect(late).toBeInstanceOf(Error);
    expect(requests.filter((request) => request.authorization === 'Bearer token-bob')).toEqual([]);
  });

  it('fails a forward call without a caller token instead of sending it on a shared session', async () => {
    const { requests } = fakeMcpServer();
    await service.connect(connectRequest({ auth: { mode: 'forward' } }));

    await expect(service.callTool('upstream', 'echo', {})).rejects.toThrow(RemoteAuthError);
    await expect(service.readResource('upstream', 'res://x', { authInfo: {} })).rejects.toThrow(
      'the caller has no token to forward',
    );
    expect(requests.filter((request) => request.method === 'tools/call')).toEqual([]);
  });

  it('fails a mapped call whose mapper gives no credentials', async () => {
    fakeMcpServer();
    const mapper = () => ({ type: 'bearer' as const, value: '' });
    await service.connect(connectRequest({ auth: { mode: 'mapped', mapper } }));

    await expect(service.callTool('upstream', 'echo', {})).rejects.toThrow(
      'the remoteAuth mapper gave no credentials for the caller',
    );
  });

  it('fails a mapped call whose mapper gives a blank credential, and does not send it', async () => {
    const { requests } = fakeMcpServer();
    const mapper = () => ({ type: 'bearer' as const, value: '  ' });
    await service.connect(connectRequest({ auth: { mode: 'mapped', mapper } }));

    await expect(service.callTool('upstream', 'echo', {})).rejects.toThrow(RemoteAuthError);
    expect(requests.filter((request) => request.method === 'tools/call')).toEqual([]);
  });

  it('closes every caller session when the remote disconnects', async () => {
    const { requests } = fakeMcpServer();
    await service.connect(connectRequest({ auth: { mode: 'forward' } }));
    await service.callTool('upstream', 'echo', {}, { authInfo: { token: 'user-token' } });

    await service.disconnect('upstream');

    expect(requests.filter((request) => request.method === 'DELETE')).toEqual([
      expect.objectContaining({ authorization: 'Bearer user-token' }),
    ]);
  });

  it('forwards one claim of the caller token with tokenClaim, under headerName', async () => {
    const { requests } = fakeMcpServer();
    await service.connect(
      connectRequest({ auth: { mode: 'forward', tokenClaim: 'upstream_token', headerName: 'x-api-key' } }),
    );

    await service.callTool('upstream', 'echo', {}, { authInfo: { token: jwt({ upstream_token: 'abc' }) } });

    expect(requests.find((request) => request.method === 'tools/call')?.apiKey).toBe('Bearer abc');
  });

  it('sends mapped credentials for the caller', async () => {
    const { requests } = fakeMcpServer();
    await service.connect(
      connectRequest({
        auth: { mode: 'mapped', mapper: (authInfo) => ({ type: 'apiKey', value: `key-for-${authInfo?.clientId}` }) },
      }),
    );

    await service.callTool('upstream', 'echo', {}, { authInfo: { clientId: 'desk' } });

    expect(requests.find((request) => request.method === 'tools/call')?.apiKey).toBe('key-for-desk');
  });

  it('fails the call with RemoteAuthError when the mapper throws', async () => {
    fakeMcpServer();
    await service.connect(
      connectRequest({
        auth: {
          mode: 'mapped',
          mapper: () => {
            throw new Error('no key for this caller');
          },
        },
      }),
    );

    await expect(service.callTool('upstream', 'echo', {})).rejects.toThrow(RemoteAuthError);
  });

  it('fails a call the remote refused with HTTP 401 with RemoteAuthError, without retrying it', async () => {
    const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 1, failWithStatus: 401 });
    await service.connect(connectRequest({ transportOptions: { retryAttempts: 2, retryDelayMs: 1 } }));

    await expect(service.callTool('upstream', 'echo', {})).rejects.toThrow(
      'Authentication failed for remote server "upstream": the remote server refused the credentials (HTTP 401)',
    );
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
  });

  it('retries a call retryAttempts times, waiting retryDelayMs', async () => {
    const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 2, annotations: { idempotentHint: true } });
    await service.connect(connectRequest({ transportOptions: { retryAttempts: 2, retryDelayMs: 1 } }));

    await expect(service.callTool('upstream', 'echo', {})).resolves.toEqual(expect.objectContaining({}));
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(3);
  });

  it.each([503, 429, 408])(
    'retries a call of a read-only tool the remote answered with HTTP %i, whatever the body says',
    async (status) => {
      const annotations = { readOnlyHint: true };
      const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 2, failWithStatus: status, annotations });
      await service.connect(connectRequest({ transportOptions: { retryAttempts: 2, retryDelayMs: 1 } }));

      await expect(service.callTool('upstream', 'echo', {})).resolves.toEqual(expect.objectContaining({}));
      expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(3);
    },
  );

  it.each([
    ['the connection drops', {}, 1],
    ['HTTP 500', { failWithStatus: 500 }, 1],
    ['HTTP 503', { failWithStatus: 503 }, 1],
    ['no answer in time', { hang: true }, 1],
    ['a tool that says it is not idempotent', { annotations: { idempotentHint: false, readOnlyHint: false } }, 1],
    ['HTTP 429', { failWithStatus: 429 }, 2],
    ['HTTP 503 with Retry-After', { failWithStatus: 503, retryAfter: '0' }, 2],
  ])('calls a tool without a hint again only when it surely did not run: %s', async (_name, failure, calls) => {
    const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 1, ...failure });
    await service.connect(connectRequest({ transportOptions: { timeout: 50, retryAttempts: 2, retryDelayMs: 1 } }));

    await service.callTool('upstream', 'echo', {}).catch(() => undefined);
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(calls);
  });

  it('retries a call of an idempotent tool that ran past transportOptions.timeout', async () => {
    const annotations = { idempotentHint: true };
    const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 1, hang: true, annotations });
    await service.connect(connectRequest({ transportOptions: { timeout: 50, retryAttempts: 2, retryDelayMs: 1 } }));

    await expect(service.callTool('upstream', 'echo', {})).resolves.toEqual(expect.objectContaining({}));
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(2);
  });

  it('clears the call timeout once the call settles', async () => {
    fakeMcpServer();
    await service.connect(connectRequest({ transportOptions: { timeout: 43_210 } }));
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

    await service.callTool('upstream', 'echo', {});

    const callTimeoutIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 43_210);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(setTimeoutSpy.mock.results[callTimeoutIndex]?.value);
  });

  it('does not retry a call the remote rejected with HTTP 400', async () => {
    const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 1, failWithStatus: 400 });
    await service.connect(connectRequest({ transportOptions: { retryAttempts: 2, retryDelayMs: 1 } }));

    await expect(service.callTool('upstream', 'echo', {})).rejects.toThrow('Remote tool "echo" on "upstream" failed');
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
  });

  it('does not retry with retryAttempts: 0', async () => {
    const { requests } = fakeMcpServer({ failCallsBeforeSuccess: 1 });
    await service.connect(connectRequest({ transportOptions: { retryAttempts: 0 } }));

    await expect(service.callTool('upstream', 'echo', {})).rejects.toThrow();
    expect(requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
  });
});
