import { createRequestStore, setWorkerBindings, startSharedWork, workerBinding } from '@frontmcp/utils';

import { AuthStoreDurableObject, DurableObjectStorageClient, StorageDurableObject } from '../auth-store';
import { createDecoratedWorker } from '../decorated-worker';

const createFetchHandler = jest.fn();
const createForGraph = jest.fn();
const tick = jest.fn(async (_env: unknown) => undefined);
const getServerlessConfig = jest.fn();
const buildPersistentWebStandardMcp = jest.fn();
const runHttpRequestFlowWeb = jest.fn();
const handedOverWork = jest.fn();

jest.mock('@frontmcp/sdk', () => {
  const { applyProductionThrottle, createDeferredServerBuild, describeConfigIssues, startupFailureResponse } =
    jest.requireActual('@frontmcp/sdk');
  return {
    applyProductionThrottle,
    isHostedSessionId: (id: string) => id === 'session-1',
    // The real one hands the request on from the flow of the Worker, which this spec has not
    forwardToHostedSession: (forward: unknown) => ({ forward }),
    FrontMcpInstance: {
      createFetchHandler: (...args: unknown[]) => createFetchHandler(...args),
      createForGraph: (...args: unknown[]) => createForGraph(...args),
    },
    getServerlessConfig: () => getServerlessConfig(),
    buildPersistentWebStandardMcp: (...args: unknown[]) => buildPersistentWebStandardMcp(...args),
    runHttpRequestFlowWeb: (...args: unknown[]) => runHttpRequestFlowWeb(...args),
    handedOverWork: (...args: unknown[]) => handedOverWork(...args),
    createDeferredServerBuild,
    describeConfigIssues,
    startupFailureResponse,
    ServerClock: class {
      readonly tick = tick;
    },
  };
});

const serverConfig = { info: { name: 'decorated', version: '1.0.0' }, apps: [] };

beforeEach(() => {
  jest.clearAllMocks();
  getServerlessConfig.mockReturnValue(serverConfig);
});

describe('createDecoratedWorker', () => {
  it('serves the decorated server through createFetchHandler, built once, with ctx and env forwarded', async () => {
    const handler = jest.fn(async () => new Response('served'));
    createFetchHandler.mockResolvedValue(handler);
    const worker = createDecoratedWorker();
    const env = { NODE_ENV: 'production' };
    const ctx = { waitUntil: jest.fn() };

    const first = await worker.fetch(new Request('https://w.example.com/mcp'), env, ctx);
    await worker.fetch(new Request('https://w.example.com/mcp'), env, ctx);

    expect(await first.text()).toBe('served');
    expect(createFetchHandler).toHaveBeenCalledTimes(1);
    expect(createFetchHandler).toHaveBeenCalledWith(serverConfig, { sessionRouter: undefined });
    expect(handler).toHaveBeenCalledWith(expect.any(Request), ctx, env);
  });

  it('goes on creating the handler after the request that needed it first ended', async () => {
    createFetchHandler.mockResolvedValue(jest.fn(async () => new Response('served')));
    const worker = createDecoratedWorker();
    const ctx = { waitUntil: jest.fn() };
    (globalThis as Record<string, unknown>)['EdgeRuntime'] = 'edge-runtime';

    try {
      await worker.fetch(new Request('https://w.example.com/mcp'), {}, ctx);
    } finally {
      delete (globalThis as Record<string, unknown>)['EdgeRuntime'];
    }

    expect(ctx.waitUntil.mock.calls).toEqual([[expect.any(Promise)]]);
  });

  it('builds the server outside the request a call reaches it from, and serves that call in it', async () => {
    const request = createRequestStore<string>();
    const ranIn: Array<string | undefined> = [];
    createFetchHandler.mockImplementation(async () => {
      ranIn.push(request.getStore());
      return async () => {
        ranIn.push(request.getStore());
        return new Response('served');
      };
    });
    const worker = createDecoratedWorker();

    await request.run('first', () => worker.fetch(new Request('https://w.example.com/mcp')));

    expect(ranIn).toEqual([undefined, 'first']);
  });

  it("records the request's env before the server is built, where the Cloudflare stores find their bindings", async () => {
    const env = { FRONTMCP_STORE: { idFromName: jest.fn(), get: jest.fn() } };
    createFetchHandler.mockImplementation(async () => {
      expect(workerBinding('FRONTMCP_STORE')).toBe(env.FRONTMCP_STORE);
      return async () => new Response('served');
    });
    const worker = createDecoratedWorker();

    expect(await (await worker.fetch(new Request('https://w.example.com/mcp'), env)).text()).toBe('served');
    expect(worker.StorageDurableObject).toBe(StorageDurableObject);
    setWorkerBindings({});
  });

  it('has a scheduled entry with a clock alone, which ticks on the server that requests reach', async () => {
    createFetchHandler.mockResolvedValue(async () => new Response('served'));
    const env = { FRONTMCP_DB: {} };
    const worker = createDecoratedWorker({ clock: { store: { type: 'cloudflare-d1' } } });

    await worker.scheduled?.({ cron: '* * * * *' }, env);
    expect(createFetchHandler).toHaveBeenCalledTimes(1);
    await worker.fetch(new Request('https://w.example.com/mcp'), env);

    expect(tick).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledWith(env);
    expect(createFetchHandler).toHaveBeenCalledTimes(1);
    expect(createFetchHandler.mock.calls[0][1].clock).toMatchObject({ tick });
    expect(workerBinding('FRONTMCP_DB')).toBe(env.FRONTMCP_DB);
    expect(createDecoratedWorker().scheduled).toBeUndefined();
    setWorkerBindings({});
  });

  it('goes on with its start, and with work that a tick shares, after the Cron run ended', async () => {
    createFetchHandler.mockResolvedValue(async () => new Response('served'));
    const worker = createDecoratedWorker({ clock: { store: { type: 'cloudflare-d1' } } });
    let endShared = (): void => undefined;
    tick.mockImplementationOnce(async () => {
      void startSharedWork(() => new Promise<void>((resolve) => (endShared = resolve)));
      return undefined;
    });
    const ctx = { waitUntil: jest.fn() };
    (globalThis as Record<string, unknown>)['EdgeRuntime'] = 'edge-runtime';

    try {
      await worker.scheduled?.({ cron: '* * * * *' }, {}, ctx);
    } finally {
      delete (globalThis as Record<string, unknown>)['EdgeRuntime'];
    }

    expect(ctx.waitUntil.mock.calls).toEqual([[expect.any(Promise)], [expect.any(Promise)]]);
    const ended = jest.fn();
    const shared = ctx.waitUntil.mock.calls[1][0].then(ended);
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).not.toHaveBeenCalled();
    endShared();
    await shared;
  });

  it('routes requests to the sessions Durable Object binding when sessions are on', async () => {
    createFetchHandler.mockImplementation(async (_config, { sessionRouter }) => {
      return async (request: Request, _ctx: unknown, env: unknown) =>
        (await sessionRouter(request, env)).forward(request);
    });
    const stub = { fetch: jest.fn(async () => new Response('from the session')) };
    const namespace = { idFromName: jest.fn((name: string) => name), get: jest.fn(() => stub) };
    const worker = createDecoratedWorker({ sessions: { binding: 'DESK_SESSIONS' } });

    const response = await worker.fetch(
      new Request('https://w.example.com/mcp', { method: 'POST', headers: { 'mcp-session-id': 'session-1' } }),
      { DESK_SESSIONS: namespace },
    );

    expect(await response.text()).toBe('from the session');
    expect(namespace.idFromName).toHaveBeenCalledWith('session-1');
  });

  it('keeps no sessions without its binding, which one warning names, until it has it', async () => {
    createFetchHandler.mockImplementation(async (_config, { sessionRouter }) => {
      return async (request: Request, _ctx: unknown, env: unknown) =>
        (await sessionRouter(request, env))?.forward(request) ?? new Response('served');
    });
    const stub = { fetch: jest.fn(async () => new Response('from the session')) };
    const FRONTMCP_SESSIONS = { idFromName: jest.fn((name: string) => name), get: jest.fn(() => stub) };
    const inSession = () =>
      new Request('https://w.example.com/mcp', { method: 'POST', headers: { 'mcp-session-id': 'session-1' } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const worker = createDecoratedWorker({ sessions: {} });

    expect(await (await worker.fetch(inSession(), {})).text()).toBe('served');
    expect(await (await worker.fetch(inSession(), {})).text()).toBe('served');
    expect(await (await worker.fetch(inSession(), { FRONTMCP_SESSIONS })).text()).toBe('from the session');

    expect(createFetchHandler.mock.calls).toEqual([[serverConfig, expect.objectContaining({ keepsSessions: false })]]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('bound as "FRONTMCP_SESSIONS"')]]);
    warn.mockRestore();
  });

  it('answers, without throwing, when the session Durable Object cannot build a scope from the config', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    createForGraph.mockResolvedValue({ getPrimaryScope: () => undefined, emitProvidersReady: jest.fn() });
    const worker = createDecoratedWorker({ sessions: {} });
    const durableObject = new worker.SessionDurableObject({}, { NODE_ENV: 'production' });

    const response = await durableObject.fetch(
      new Request('https://w.example.com/mcp', { method: 'POST', headers: { 'x-frontmcp-session-id': 'session-3' } }),
    );

    expect(response.status).toBe(503);
    expect(buildPersistentWebStandardMcp).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('session Durable Object failed to start'),
      expect.any(Error),
    );
    error.mockRestore();
  });

  it("keeps local auth's state in the auth store reached through the request's env", async () => {
    getServerlessConfig.mockReturnValue({ ...serverConfig, auth: { mode: 'local' } });
    createFetchHandler.mockResolvedValue(async () => new Response('served'));
    const worker = createDecoratedWorker({ authStore: { binding: 'DESK_AUTH' } });
    const authStore = new AuthStoreDurableObject({
      storage: {
        get: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
        list: async () => new Map(),
      },
    });
    const namespace = { idFromName: jest.fn((name: string) => name), get: jest.fn(() => authStore) };

    await worker.fetch(new Request('https://w.example.com/mcp'), { DESK_AUTH: namespace });

    const [config, handlerOptions] = createFetchHandler.mock.calls[0];
    const adapter = config.auth.tokenStorage.adapter as DurableObjectStorageClient;
    expect(adapter).toBeInstanceOf(DurableObjectStorageClient);
    expect(handlerOptions).toEqual({ sessionRouter: undefined });
    await expect(adapter.ping()).resolves.toBe(true);
    expect(worker.AuthStoreDurableObject).toBe(AuthStoreDurableObject);
  });

  it('says how to load the server when no decorated server was loaded in serverless mode', async () => {
    getServerlessConfig.mockReturnValue(undefined);
    const worker = createDecoratedWorker();

    await expect(worker.fetch(new Request('https://w.example.com/mcp'))).rejects.toThrow(
      /no @FrontMcp server was loaded in serverless mode/,
    );
  });

  it("builds the session Durable Object's scope from the decorated config and bridges its env", async () => {
    const scope = { id: 'primary' };
    const emitProvidersReady = jest.fn();
    createForGraph.mockResolvedValue({ getPrimaryScope: () => scope, emitProvidersReady });
    buildPersistentWebStandardMcp.mockResolvedValue({ server: {}, transport: {} });
    runHttpRequestFlowWeb.mockResolvedValue(new Response('session reply'));
    const bridgeEnv = jest.fn();
    const env = { MCP_SESSION_SECRET: 'configured' };
    const worker = createDecoratedWorker({ sessions: {}, bridgeEnv });
    const durableObject = new worker.SessionDurableObject({}, env);

    const response = await durableObject.fetch(
      new Request('https://w.example.com/mcp', { method: 'POST', headers: { 'x-frontmcp-session-id': 'session-2' } }),
    );

    expect(await response.text()).toBe('session reply');
    expect(createForGraph).toHaveBeenCalledWith(serverConfig, { clock: undefined, backgroundRuns: undefined });
    expect(emitProvidersReady).toHaveBeenCalledTimes(1);
    expect(bridgeEnv).toHaveBeenCalledWith(env);
    expect(buildPersistentWebStandardMcp).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ sessionId: 'session-2' }),
    );
  });

  it('hands the background runs of the Worker, its sessions and its runs over to the objects of `runs`', async () => {
    const scopes = [{ id: 'primary' }, { id: 'admin' }];
    createFetchHandler.mockResolvedValue(async () => new Response('served'));
    createForGraph.mockResolvedValue({
      getPrimaryScope: () => scopes[0],
      getScopes: () => scopes,
      emitProvidersReady: jest.fn(),
    });
    handedOverWork.mockResolvedValue({ endUnfinished: jest.fn() });
    const worker = createDecoratedWorker({ runs: { binding: 'DESK_RUNS' } });
    const env = { DESK_RUNS: { idFromName: jest.fn(), get: jest.fn() } };

    await worker.fetch(new Request('https://w.example.com/mcp'), env);
    const [, { backgroundRuns }] = createFetchHandler.mock.calls[0];
    expect(() => backgroundRuns.assertReady()).not.toThrow();

    const address = { runId: 'task-1', handOver: 1 };
    const storage = { get: async () => ({ phase: 'started', run: address }), deleteAll: jest.fn() };
    await new worker.RunDurableObject({ id: 'object', storage }, env).alarm();

    expect(createForGraph).toHaveBeenCalledWith(serverConfig, { backgroundRuns });
    expect(handedOverWork).toHaveBeenCalledWith({ scopes, platformEnv: env }, address);
    expect(storage.deleteAll).toHaveBeenCalledTimes(1);
  });
});
