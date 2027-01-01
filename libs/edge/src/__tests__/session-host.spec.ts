import { createEdgeSessionDurableObject, createEdgeSessionRouter } from '../session-host';

/**
 * Unit tests for the Cloudflare Durable Object session host.
 *
 * The real `http:request` flow + persistent transport are exercised by the
 * SDK's own suites; here we mock the SDK seams (`buildPersistentWebStandardMcp`,
 * `runHttpRequestFlowWeb`) and `randomUUID` so we can verify the edge-specific
 * WIRING in isolation, without spinning up a server:
 *   - the router offers the Worker's flow a transport that forwards to the per-session DO
 *     addressed by an `Mcp-Session-Id` it issued, leaves every other request to the Worker's flow with a transport that
 *     opens a session, stamps the bridge header, and falls back to stateless
 *     (undefined) when the binding is absent or for CORS preflight;
 *   - the DO bridges `env`, builds its scope + persistent pair once (memoized),
 *     resets the memo + rethrows on a build failure, and returns a 404 when the
 *     flow declines the request.
 */
let uuidCounter = 0;

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  randomUUID: jest.fn(() => `uuid-${++uuidCounter}`),
}));

/** The tests' stand-in for a sealed session id: `openHostedSession` issues `issued-<n>`. */
const isIssued = (id: string) => id.startsWith('issued-');
const buildPersistentWebStandardMcp = jest.fn();
const runHttpRequestFlowWeb = jest.fn();

jest.mock('@frontmcp/sdk', () => {
  // The deferred-build helpers are plain logic; use the real ones.
  const { createDeferredServerBuild, describeConfigIssues, startupFailureResponse } =
    jest.requireActual('@frontmcp/sdk');
  return {
    buildPersistentWebStandardMcp: (...args: unknown[]) => buildPersistentWebStandardMcp(...args),
    runHttpRequestFlowWeb: (...args: unknown[]) => runHttpRequestFlowWeb(...args),
    createDeferredServerBuild,
    describeConfigIssues,
    startupFailureResponse,
    isHostedSessionId: (id: string) => isIssued(id),
    forwardToHostedSession: (forward: (request: Request) => Promise<Response>) => ({
      transport: { handleRequest: forward },
      forward,
    }),
    openHostedSession: (open: (request: Request, sessionId: string) => Promise<Response>) => ({
      transport: { handleRequest: (request: Request) => open(request, 'issued-1') },
    }),
  };
});

const SESSION_ID_HEADER = 'x-frontmcp-session-id';

beforeEach(() => {
  uuidCounter = 0;
  buildPersistentWebStandardMcp.mockReset();
  runHttpRequestFlowWeb.mockReset();
});

interface StubFetch {
  fetch: jest.Mock<Promise<Response>, [Request]>;
}

function fakeNamespace(): {
  binding: { idFromName: jest.Mock; get: jest.Mock };
  lastStub?: StubFetch;
  lastRequest?: Request;
  idFromNameCalls: string[];
} {
  const ctx: {
    binding: { idFromName: jest.Mock; get: jest.Mock };
    lastStub?: StubFetch;
    lastRequest?: Request;
    idFromNameCalls: string[];
  } = {
    idFromNameCalls: [],
    binding: {
      idFromName: jest.fn((name: string) => {
        ctx.idFromNameCalls.push(name);
        return { __id: name };
      }),
      get: jest.fn(() => {
        const stub: StubFetch = {
          fetch: jest.fn(async (req: Request) => {
            ctx.lastRequest = req;
            return new Response('ok', { status: 200 });
          }),
        };
        ctx.lastStub = stub;
        return stub;
      }),
    },
  };
  return ctx;
}

describe('createEdgeSessionRouter', () => {
  it('starts no DO for a request without a session id, until its transport opens a session', async () => {
    const router = createEdgeSessionRouter('FRONTMCP_SESSIONS');
    const ns = fakeNamespace();
    const request = new Request('https://w.example.com/mcp', { method: 'POST' });

    const pair = (await router(request, { FRONTMCP_SESSIONS: ns.binding })) as {
      transport: { handleRequest(request: Request): Promise<Response> };
    };
    expect(ns.binding.get).not.toHaveBeenCalled();

    expect((await pair.transport.handleRequest(request)).status).toBe(200);
    expect(ns.idFromNameCalls).toEqual(['issued-1']);
    expect(ns.lastRequest?.headers.get(SESSION_ID_HEADER)).toBe('issued-1');
  });

  it('addresses the DO of an existing Mcp-Session-Id once the flow of the Worker forwards the request', async () => {
    const router = createEdgeSessionRouter('FRONTMCP_SESSIONS');
    const ns = fakeNamespace();
    const request = new Request('https://w.example.com/mcp', {
      method: 'POST',
      headers: { 'mcp-session-id': 'issued-7', 'x-frontmcp-session-opened': 'true' },
    });

    const pair = (await router(request, { FRONTMCP_SESSIONS: ns.binding })) as {
      forward(request: Request): Promise<Response>;
    };
    expect(ns.binding.get).not.toHaveBeenCalled();

    expect((await pair.forward(request)).status).toBe(200);
    expect(ns.idFromNameCalls).toEqual(['issued-7']);
    expect(Object.fromEntries(ns.lastRequest?.headers ?? [])).toMatchObject({
      [SESSION_ID_HEADER]: 'issued-7',
      'x-frontmcp-session-opened': 'false',
      'x-frontmcp-session-admitted': 'true',
    });
  });

  it('falls back to stateless (undefined) when the binding is absent', async () => {
    const router = createEdgeSessionRouter('FRONTMCP_SESSIONS');
    const request = new Request('https://w.example.com/mcp', { method: 'POST' });

    expect(await router(request, {})).toBeUndefined();
    expect(await router(request, undefined)).toBeUndefined();
  });

  it('falls back to stateless when the binding is not a DurableObjectNamespace shape', async () => {
    const router = createEdgeSessionRouter('FRONTMCP_SESSIONS');
    const request = new Request('https://w.example.com/mcp', { method: 'POST' });

    // Present but missing idFromName/get.
    expect(await router(request, { FRONTMCP_SESSIONS: {} })).toBeUndefined();
    expect(await router(request, { FRONTMCP_SESSIONS: { idFromName: () => 1 } })).toBeUndefined();
  });

  it('does not route CORS preflight (OPTIONS) — leaves it to the adapter', async () => {
    const router = createEdgeSessionRouter('FRONTMCP_SESSIONS');
    const ns = fakeNamespace();
    const request = new Request('https://w.example.com/mcp', { method: 'OPTIONS' });

    expect(await router(request, { FRONTMCP_SESSIONS: ns.binding })).toBeUndefined();
    expect(ns.binding.get).not.toHaveBeenCalled();
  });
});

type EdgeScope = Awaited<ReturnType<Parameters<typeof createEdgeSessionDurableObject>[0]>>;

describe('createEdgeSessionDurableObject', () => {
  function makeScope(): EdgeScope {
    return { __scope: true, notifications: { followChanges: () => undefined } } as unknown as EdgeScope;
  }

  it.each([
    ['ends', (controller: ReadableStreamDefaultController) => controller.close()],
    ['fails', (controller: ReadableStreamDefaultController) => controller.error(new Error('the transport broke'))],
  ])('stops following changes when the stream of the client %s', async (_label, end) => {
    const stop = jest.fn();
    const followChanges = () => ({ connected: Promise.resolve(true), stop });
    const scope = { __scope: true, notifications: { followChanges } } as unknown as EdgeScope;
    buildPersistentWebStandardMcp.mockResolvedValue({ __pair: true });
    let endStream: () => void = () => undefined;
    const body = new ReadableStream({ start: (controller) => void (endStream = () => end(controller)) });
    runHttpRequestFlowWeb.mockResolvedValue(new Response(body));
    const SessionObject = createEdgeSessionDurableObject(async () => scope, jest.fn());
    const response = await new SessionObject({}, {}).fetch(new Request('https://worker.example/'));
    expect(stop).not.toHaveBeenCalled();

    endStream();
    await response.text().catch(() => undefined);

    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('bridges env, builds scope + persistent pair once, and runs the flow', async () => {
    const scope = makeScope();
    const buildScope = jest.fn(async () => scope);
    const bridgeEnv = jest.fn();
    buildPersistentWebStandardMcp.mockResolvedValue({ __pair: true });
    runHttpRequestFlowWeb.mockResolvedValue(new Response('flow-ok', { status: 200 }));

    const DO = createEdgeSessionDurableObject(buildScope, bridgeEnv);
    const env = { MCP_SESSION_SECRET: 's' };
    const instance = new DO({ __state: true }, env);

    const req1 = new Request('https://w/mcp', { headers: { [SESSION_ID_HEADER]: 'sess-1' } });
    const res1 = await instance.fetch(req1);
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe('flow-ok');

    expect(bridgeEnv).toHaveBeenCalledWith(env);
    expect(buildScope).toHaveBeenCalledTimes(1);
    expect(buildScope).toHaveBeenCalledWith(env);
    expect(buildPersistentWebStandardMcp).toHaveBeenCalledWith(scope, { sessionId: 'sess-1' });
    // #536 — the DO forwards its own bindings so tools can reach KV/D1/R2 through
    // the request context, the same way the stateless worker path does.
    expect(runHttpRequestFlowWeb).toHaveBeenCalledWith(scope, req1, {
      env,
      persistent: { __pair: true },
      isAdmitted: false,
      isCounted: false,
    });

    // Second request reuses the memoized scope + pair (built once).
    const req2 = new Request('https://w/mcp', { headers: { [SESSION_ID_HEADER]: 'sess-1' } });
    await instance.fetch(req2);
    expect(buildScope).toHaveBeenCalledTimes(1);
    expect(buildPersistentWebStandardMcp).toHaveBeenCalledTimes(1);
    expect(runHttpRequestFlowWeb).toHaveBeenCalledTimes(2);
  });

  it('derives the session id from mcp-session-id, then mints one when neither header is present', async () => {
    const buildScope = jest.fn(async () => makeScope());
    buildPersistentWebStandardMcp.mockResolvedValue({ __pair: true });
    runHttpRequestFlowWeb.mockResolvedValue(new Response('ok'));

    const DO = createEdgeSessionDurableObject(buildScope, jest.fn());

    // mcp-session-id fallback (no bridge header).
    const a = new DO({}, {});
    await a.fetch(new Request('https://w/mcp', { headers: { 'mcp-session-id': 'from-mcp' } }));
    expect(buildPersistentWebStandardMcp).toHaveBeenLastCalledWith(expect.anything(), { sessionId: 'from-mcp' });

    // No id headers at all → randomUUID.
    const b = new DO({}, {});
    await b.fetch(new Request('https://w/mcp'));
    expect(buildPersistentWebStandardMcp).toHaveBeenLastCalledWith(expect.anything(), { sessionId: 'uuid-1' });
  });

  it('returns a 404 JSON response when the flow declines (undefined)', async () => {
    const buildScope = jest.fn(async () => makeScope());
    buildPersistentWebStandardMcp.mockResolvedValue({ __pair: true });
    runHttpRequestFlowWeb.mockResolvedValue(undefined);

    const DO = createEdgeSessionDurableObject(buildScope, jest.fn());
    const instance = new DO({}, {});

    const res = await instance.fetch(new Request('https://w/mcp', { headers: { [SESSION_ID_HEADER]: 's' } }));
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ error: 'Not Found' });
  });

  it('answers a failed buildScope, keeps it for its retry delay, then the next request retries', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const buildScope = jest
        .fn()
        .mockRejectedValueOnce(new Error('scope build failed'))
        .mockResolvedValueOnce(makeScope());
      buildPersistentWebStandardMcp.mockResolvedValue({ __pair: true });
      runHttpRequestFlowWeb.mockResolvedValue(new Response('ok', { status: 200 }));

      const DO = createEdgeSessionDurableObject(buildScope, jest.fn());
      const instance = new DO({}, {});
      const request = () => new Request('https://w/mcp', { headers: { [SESSION_ID_HEADER]: 's' } });

      // Answered, not thrown to the platform, and not rebuilt within the retry delay.
      const refused = await instance.fetch(request());
      const refusedAgain = await instance.fetch(request());
      expect([refused.status, refusedAgain.status]).toEqual([503, 503]);
      expect(buildScope).toHaveBeenCalledTimes(1);

      // After the delay the next request retries buildScope and succeeds.
      now.mockReturnValue(1_001_000);
      const res = await instance.fetch(request());
      expect(res.status).toBe(200);
      expect(buildScope).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      consoleError.mockRestore();
    }
  });
});
