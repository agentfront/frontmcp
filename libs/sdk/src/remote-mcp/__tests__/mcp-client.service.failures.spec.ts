/**
 * What counts as a failure of a remote app, for its circuit breaker and its health; when it is connected again; and what
 * a caller gets of an answer that is no result.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import type { FrontMcpLogger } from '../../common';
import { RemoteUnfinishedResultError } from '../../errors';
import { McpClientService } from '../mcp-client.service';
import type { McpClientServiceOptions } from '../mcp-client.types';

type Answer = (id: number) => Response | Promise<Response>;

const rpc = (id: number, body: object) => Response.json({ jsonrpc: '2.0', id, ...body });
const failure = (status: number, text = 'No') => new Response(text, { status });
const serverInfo = { name: 'shop', version: '1' };
const never = () => new Promise<Response>(() => undefined);

describe('a remote app that fails', () => {
  let service: McpClientService;
  let logger: FrontMcpLogger;
  /** The remote's answer to each method that is not as usual. */
  let answers: Record<string, Answer>;
  let requests: string[];

  async function connect(options: McpClientServiceOptions = {}) {
    service = new McpClientService(logger, { enableHealthCheck: false, enableAutoReconnect: false, ...options });
    await service.connect({
      appId: 'shop',
      name: 'shop',
      transportType: 'http',
      url: 'http://remote.test/mcp',
      transportOptions: { fallbackToSSE: false, retryAttempts: 0, timeout: 50 },
    });
  }

  const call = () => service.callTool('shop', 'cart', {}).catch((error: Error) => error);
  const circuit = () => service.getCircuitBreakerStatus('shop');

  async function callTimes(times: number) {
    for (let count = 0; count < times; count += 1) await call();
    await new Promise((done) => setTimeout(done, 20));
  }

  beforeEach(() => {
    answers = {};
    requests = [];
    logger = createMockLogger();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return failure(405);
      const { id, method } = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (id === undefined) return new Response(null, { status: 202 });
      requests.push(method);
      if (answers[method]) return answers[method](id);
      const results: Record<string, object> = {
        initialize: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo,
        },
        'tools/list': { tools: [{ name: 'cart', inputSchema: { type: 'object' } }] },
        'resources/list': { resources: [] },
        'resources/templates/list': { resourceTemplates: [] },
        'prompts/list': { prompts: [{ name: 'greet' }] },
      };
      return rpc(id, { result: results[method] ?? { content: [] } });
    });
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  it.each<[string, Answer]>([
    ['a JSON-RPC error', (id) => rpc(id, { error: { code: -32602, message: 'No transport of that name' } })],
    ['a JSON-RPC error with a number of its own', (id) => rpc(id, { error: { code: 503, message: 'No' } })],
    ['HTTP 403', () => failure(403)],
    ['HTTP 429', () => failure(429)],
    ['a question', (id) => rpc(id, { result: { content: [], resultType: 'input_required' } })],
  ])('stays open for others after calls that it answers with %s', async (_name, answer) => {
    answers['tools/call'] = answer;
    await connect({ enableHealthCheck: true, enableAutoReconnect: true, autoReconnectDelayMs: 1 });
    await callTimes(6);

    expect(circuit()).toMatchObject({ state: 'closed', failureCount: 0 });
    expect(service.getHealthStatus('shop')?.status).toBe('healthy');
    expect(requests.filter((method) => method === 'initialize')).toHaveLength(1);
  });

  it.each<[string, Answer]>([
    ['HTTP 503', () => failure(503)],
    ['no answer', never],
  ])('opens its circuit after five calls with %s', async (_name, answer) => {
    answers['tools/call'] = answer;
    await connect();
    await callTimes(5);

    expect(circuit()?.state).toBe('open');
    expect(await call()).toMatchObject({ code: 'REMOTE_CIRCUIT_OPEN' });
  });

  it('counts a call without an answer only while the check of the gateway fails too', async () => {
    answers['tools/call'] = never;
    await connect({ enableHealthCheck: true });
    await callTimes(5);
    expect(circuit()?.failureCount).toBe(0);

    answers['tools/list'] = () => failure(500);
    await callTimes(5);
    expect(circuit()?.state).toBe('open');
    expect(service.getHealthStatus('shop')?.status).toBe('unhealthy');
  });

  it('is connected again after it ended the session', async () => {
    await connect({ enableHealthCheck: true, enableAutoReconnect: true, autoReconnectDelayMs: 1 });
    const ended = () => failure(404, 'Session not found');
    answers = {
      'tools/call': ended,
      'tools/list': ended,
      initialize: (id) => {
        answers = {};
        return rpc(id, { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo } });
      },
    };
    for (let count = 0; count < 3; count += 1) await callTimes(1);

    expect(requests.filter((method) => method === 'initialize')).toHaveLength(2);
    expect(await call()).toEqual({ content: [] });
  });

  it('is tried again after a pause that doubles up to a longest one, for as long as it is away', async () => {
    await connect({ enableAutoReconnect: true, autoReconnectDelayMs: 4, maxAutoReconnectAttempts: 3 });
    answers = { 'tools/call': () => Promise.reject(new Error('Connection lost')), initialize: () => failure(503) };
    await call();
    await new Promise((done) => setTimeout(done, 250));

    const lines = jest.mocked(logger.info).mock.calls.map(([line]) => line);
    const pauses = lines.flatMap((line) => /auto-reconnect for shop in (\d+)ms/.exec(line)?.[1] ?? []);
    expect(pauses.slice(0, 5)).toEqual(['4', '8', '16', '16', '16']);
    const warnings = jest.mocked(logger.warn).mock.calls.map(([line]) => line);
    expect(warnings.filter((line) => line.includes('is still away after 3'))).toHaveLength(1);

    answers = {};
    await new Promise((done) => setTimeout(done, 60));
    expect(await call()).toEqual({ content: [] });
  });

  it('gives a caller neither a question nor a task as a result, nor their fields', async () => {
    await connect();
    const answer = (result: object) => (id: number) => rpc(id, { result });
    for (const resultType of ['input_required', 'task', 'upload_required']) {
      answers = {
        'tools/call': answer({ content: [], resultType }),
        'resources/read': answer({ contents: [], resultType }),
        'prompts/get': answer({ messages: [], resultType }),
      };
      expect(await call()).toMatchObject({ originalError: expect.any(RemoteUnfinishedResultError) });
      await expect(service.readResource('shop', 'shop://1')).rejects.toThrow('with a question or a task');
      await expect(service.getPrompt('shop', 'greet', {})).rejects.toThrow('with a question or a task');
    }

    const content = [{ type: 'text', text: 'Done' }];
    const structuredContent = { resultType: 'task' };
    answers['tools/call'] = answer({ content, structuredContent, requestState: 'a', inputRequests: {} });
    expect(await call()).toEqual({ content, structuredContent });
  });
});
