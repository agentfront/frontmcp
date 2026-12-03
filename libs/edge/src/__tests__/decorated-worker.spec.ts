import { createDecoratedWorker } from '../decorated-worker';

const createFetchHandler = jest.fn();
const createForGraph = jest.fn();
const getServerlessConfig = jest.fn();
const buildPersistentWebStandardMcp = jest.fn();
const runHttpRequestFlowWeb = jest.fn();

jest.mock('@frontmcp/sdk', () => {
  const { createDeferredServerBuild, describeConfigIssues, startupFailureResponse } =
    jest.requireActual('@frontmcp/sdk');
  return {
    FrontMcpInstance: {
      createFetchHandler: (...args: unknown[]) => createFetchHandler(...args),
      createForGraph: (...args: unknown[]) => createForGraph(...args),
    },
    getServerlessConfig: () => getServerlessConfig(),
    buildPersistentWebStandardMcp: (...args: unknown[]) => buildPersistentWebStandardMcp(...args),
    runHttpRequestFlowWeb: (...args: unknown[]) => runHttpRequestFlowWeb(...args),
    createDeferredServerBuild,
    describeConfigIssues,
    startupFailureResponse,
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

  it('routes requests to the sessions Durable Object binding when sessions are on', async () => {
    createFetchHandler.mockImplementation(async (_config, { sessionRouter }) => {
      return (request: Request, _ctx: unknown, env: unknown) => sessionRouter(request, env);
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
    expect(error).toHaveBeenCalledWith(expect.stringContaining('session Durable Object failed to start'), expect.any(Error));
    error.mockRestore();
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
    expect(createForGraph).toHaveBeenCalledWith(serverConfig);
    expect(emitProvidersReady).toHaveBeenCalledTimes(1);
    expect(bridgeEnv).toHaveBeenCalledWith(env);
    expect(buildPersistentWebStandardMcp).toHaveBeenCalledWith(scope, expect.objectContaining({ sessionId: 'session-2' }));
  });
});
