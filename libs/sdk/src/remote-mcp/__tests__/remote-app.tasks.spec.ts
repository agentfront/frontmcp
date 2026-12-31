/** A remote app on protocol 2026-07-28 whose tools run as background tasks and ask questions. The peer is written by hand. */
import 'reflect-metadata';

import type { FrontMcpLogger, RemoteClientOptions } from '../../common';
import { McpClientService } from '../mcp-client.service';
import { buildRemoteConnectRequest } from '../remote-entries';

type Json = Record<string, unknown>;
interface Sent {
  method: string;
  params: Json;
}

const quiet = (() => {
  const logger = { info() {}, debug() {}, warn() {}, error() {}, verbose() {}, child: () => logger };
  return logger as unknown as FrontMcpLogger;
})();
const TIMES = { createdAt: '2026-12-30T00:00:00Z', lastUpdatedAt: '2026-12-30T00:00:00Z' };
const TASK = { taskId: 'export-1', status: 'working', ...TIMES, ttlMs: null, pollIntervalMs: 100 };
const DONE = { ...TASK, status: 'completed', result: { content: [{ type: 'text', text: 'exported' }] } };
const QUESTION = { method: 'elicitation/create', params: { mode: 'form', message: 'All rows?', requestedSchema: {} } };

describe('a remote app that answers with tasks', () => {
  const realFetch = globalThis.fetch;
  const services: McpClientService[] = [];
  afterEach(async () => {
    globalThis.fetch = realFetch;
    for (const service of services.splice(0)) await service.dispose();
  });

  /** Connects to a remote whose `export` tool is answered by `answer`, as is every request about its task. */
  async function remote(
    answer: (sent: Sent, nth: number) => Json | Error | Promise<Json>,
    client?: RemoteClientOptions,
    transportOptions: Json = {},
    annotations: Json = {},
  ) {
    const sent: Sent[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init?.body)) as Sent & { id: number };
      const listed: Record<string, Json> = {
        'server/discover': { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } },
        'tools/list': { tools: [{ name: 'export', inputSchema: { type: 'object', properties: {} }, annotations }] },
        'resources/list': { resources: [] },
        'resources/templates/list': { resourceTemplates: [] },
        'prompts/list': { prompts: [] },
      };
      sent.push({ method, params });
      const result =
        listed[method] ?? (await answer({ method, params }, sent.filter((s) => s.method === method).length));
      if (result instanceof Error) throw result;
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } }), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const service = new McpClientService(quiet, { enableHealthCheck: false, enableAutoReconnect: false });
    services.push(service);
    const url = 'http://far.test/mcp';
    const options = { protocolVersion: '2026-07-28' as const, retryDelayMs: 1, ...transportOptions };
    await service.connect(
      buildRemoteConnectRequest({ appId: 'far', name: 'far', url, transportOptions: options, client }),
    );
    const called = () => sent.map(({ method }) => method).filter((m) => m === 'tools/call' || m.startsWith('tasks/'));
    const declared = () => {
      const meta = sent.at(-1)?.params['_meta'] as Json;
      return meta['io.modelcontextprotocol/clientCapabilities'];
    };
    return { service, called, declared, sent };
  }

  it('waits for the task longer than one request may take', async () => {
    const { service, called, declared } = await remote(
      ({ method }, nth) => (method === 'tools/call' ? { ...TASK, resultType: 'task' } : nth < 6 ? TASK : DONE),
      undefined,
      { timeout: 300 },
    );

    expect(await service.callTool('far', 'export', {})).toMatchObject(DONE.result);
    expect(called().filter((method) => method === 'tools/call')).toHaveLength(1);
    expect(declared()).toEqual({ extensions: { 'io.modelcontextprotocol/tasks': {} } });
  });

  it('asks the remote to stop a task that nobody waits for any more, and does not call the tool again', async () => {
    const working = ({ method }: Sent): Json => (method === 'tools/call' ? { ...TASK, resultType: 'task' } : TASK);
    const late = await remote(working, { maxWaitMs: 250 });
    await expect(late.service.callTool('far', 'export', {})).rejects.toMatchObject({ originalError: { task: {} } });
    expect(late.called()).toEqual(['tools/call', 'tasks/get', 'tasks/get', 'tasks/get', 'tasks/cancel']);

    const leaving = new AbortController();
    const left = await remote(working);
    const call = left.service.callTool('far', 'export', {}, undefined, leaving.signal);
    setTimeout(() => leaving.abort(), 150);
    await expect(call).rejects.toThrow();
    expect(left.called().filter((method) => method === 'tools/call')).toHaveLength(1);
    expect(left.called().at(-1)).toBe('tasks/cancel');
  });

  it('polls again when the connection drops, and does not call the tool again', async () => {
    const { service, called } = await remote(({ method }, nth) => {
      if (method === 'tools/call') return { ...TASK, resultType: 'task' };
      return nth === 1 ? new TypeError('fetch failed') : DONE;
    });

    expect(await service.callTool('far', 'export', {})).toMatchObject(DONE.result);
    expect(called()).toEqual(['tools/call', 'tasks/get', 'tasks/get']);
  });

  it('waits for a remote that is away for some seconds, and does not stop its task', async () => {
    let awayUntil = 0;
    const { service, called } = await remote(({ method }) => {
      if (method === 'tools/call') {
        awayUntil = Date.now() + 1_500;
        return { ...TASK, resultType: 'task' };
      }
      return Date.now() < awayUntil ? new TypeError('fetch failed') : DONE;
    });

    expect(await service.callTool('far', 'export', {})).toMatchObject(DONE.result);
    expect(called()).not.toContain('tasks/cancel');
    expect(called().filter((method) => method === 'tools/call')).toHaveLength(1);
  });

  it.each([
    ['the handler of a question fails', { ...TASK, status: 'input_required', inputRequests: { q: QUESTION } }, true],
    ['the remote tells no valid state', { ...TASK, taskId: 'other' }, true],
    ['the task failed', { ...TASK, status: 'failed', error: { code: 1, message: 'no' } }, false],
    ['the task was cancelled', { ...TASK, status: 'cancelled' }, false],
  ])('asks the remote to stop the task when the call fails and the task goes on: %s', async (_name, state, stops) => {
    const onElicit = () => Promise.reject(new Error('nobody there'));
    const { service, called } = await remote(
      ({ method }) => (method === 'tools/call' ? { ...TASK, resultType: 'task' } : method === 'tasks/get' ? state : {}),
      { input: { onElicit } },
    );

    await expect(service.callTool('far', 'export', {})).rejects.toThrow();
    expect(called().includes('tasks/cancel')).toBe(stops);
    expect(called().filter((method) => method === 'tools/call')).toHaveLength(1);
  });

  it('declares no tasks with `tasks: false`, and then takes none', async () => {
    const { service, declared, called } = await remote(() => ({ ...TASK, resultType: 'task' }), { tasks: false });

    await expect(service.callTool('far', 'export', {})).rejects.toThrow('Remote tool "export" on "far" failed');
    expect(declared()).toEqual({});
    expect(called()).toEqual(['tools/call']);
  });

  it('answers the questions of a call and of its task through `input`, for the caller of that call', async () => {
    const onElicit = jest.fn(async () => ({ action: 'accept', content: { all: true } }));
    const { service, sent, declared } = await remote(
      ({ method, params }, nth) => {
        if (method === 'tools/call') {
          return params['inputResponses']
            ? { ...TASK, resultType: 'task' }
            : { resultType: 'input_required', inputRequests: { before: QUESTION }, requestState: 's' };
        }
        if (method !== 'tasks/get') return {};
        return nth === 1 ? { ...TASK, status: 'input_required', inputRequests: { during: QUESTION } } : DONE;
      },
      { input: { onElicit } },
    );
    const authInfo = { clientId: 'nour' };

    expect(await service.callTool('far', 'export', {}, { authInfo })).toMatchObject(DONE.result);
    const call = { appId: 'far', authInfo };
    expect(onElicit.mock.calls).toEqual([
      [QUESTION.params, call],
      [QUESTION.params, call],
    ]);
    expect(sent.find(({ method }) => method === 'tasks/update')?.params['inputResponses']).toEqual({
      during: { action: 'accept', content: { all: true } },
    });
    expect(declared()).toMatchObject({ elicitation: { form: {}, url: {} } });
  });

  it('asks a question once, also when the answer of an idempotent tool is lost', async () => {
    const onElicit = jest.fn(async () => ({ action: 'accept' }));
    const { service, called } = await remote(
      ({ params }) =>
        params['inputResponses']
          ? new TypeError('fetch failed')
          : { resultType: 'input_required', inputRequests: { before: QUESTION }, requestState: 's' },
      { input: { onElicit } },
      {},
      { idempotentHint: true },
    );

    await expect(service.callTool('far', 'export', {})).rejects.toThrow();
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(called()).toEqual(['tools/call', 'tools/call']);
  });

  it('waits for the person who answers longer than one request may take', async () => {
    const onElicit = () => new Promise<Json>((resolve) => setTimeout(() => resolve({ action: 'decline' }), 400));
    const { service } = await remote(
      ({ params }) =>
        params['inputResponses']
          ? DONE.result
          : { resultType: 'input_required', inputRequests: { before: QUESTION }, requestState: 's' },
      { input: { onElicit } },
      { timeout: 200 },
    );

    expect(await service.callTool('far', 'export', {})).toMatchObject(DONE.result);
  });

  it.each([
    ['maxWaitMs', { maxWaitMs: 3_000_000_000 }, {}],
    ['the timeout of a request', undefined, { timeout: 3_000_000_000 }],
  ])('waits for the task when %s is longer than a timer can be', async (_name, client, transportOptions) => {
    const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 30));
    const { service, called } = await remote(
      ({ method }) => later<Json>(method === 'tools/call' ? { ...TASK, resultType: 'task' } : DONE),
      client,
      transportOptions,
    );

    expect(await service.callTool('far', 'export', {})).toMatchObject(DONE.result);
    expect(called()).toEqual(['tools/call', 'tasks/get']);
  });

  it('asks a remote that gives no answer until the end of the wait to stop the task', async () => {
    const { service, called } = await remote(
      ({ method }) => (method === 'tools/call' ? { ...TASK, resultType: 'task' } : new TypeError('fetch failed')),
      { maxWaitMs: 300 },
    );

    await expect(service.callTool('far', 'export', {})).rejects.toThrow('Remote tool "export" on "far" failed');
    expect(called().at(-1)).toBe('tasks/cancel');
    expect(called().filter((method) => method === 'tools/call')).toHaveLength(1);
  });

  it('sends no answer that comes after maxWaitMs, and does not call the tool again', async () => {
    const onElicit = () => new Promise<Json>((resolve) => setTimeout(() => resolve({ action: 'decline' }), 300));
    const { service, called } = await remote(
      () => ({ resultType: 'input_required', inputRequests: { before: QUESTION }, requestState: 's' }),
      { input: { onElicit }, maxWaitMs: 100 },
      {},
      { idempotentHint: true },
    );

    await expect(service.callTool('far', 'export', {})).rejects.toThrow('Remote tool "export" on "far" failed');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(called()).toEqual(['tools/call']);
  });

  it('says at the start which key of `client` it does not know', () => {
    const client = { task: false } as RemoteClientOptions;
    expect(() => buildRemoteConnectRequest({ appId: 'far', name: 'far', url: 'http://far.test', client })).toThrow(
      'task',
    );
  });
});
