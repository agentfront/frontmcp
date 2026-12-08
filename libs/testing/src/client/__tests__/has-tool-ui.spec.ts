/**
 * `hasToolUI()` in 2.0 (BC2-043): `_meta['ui/component']` is gone, so a widget served from its
 * resource is read from the tool's `tools/list` entry (`_meta.ui.resourceUri`).
 */
import { McpTestClient } from '../mcp-test-client';

const BASE_URL = 'http://localhost:3004';

interface JsonRpcRequestBody {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  { name: 'weather', inputSchema: { type: 'object' }, _meta: { ui: { resourceUri: 'ui://widget/weather.html' } } },
  { name: 'plain', inputSchema: { type: 'object' } },
];

type Answer = { result: Record<string, unknown> } | { error: { code: number; message: string } };

/** Stub `fetch`: `initialize`, then `tools/list` and `tools/call` answered by `answer`. */
function stubFetch(answer: (body: JsonRpcRequestBody) => Answer): { methods: string[] } {
  const methods: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
    methods.push(body.method);
    if (body.id === undefined) return new Response(null, { status: 202 });
    const reply: Answer =
      body.method === 'initialize'
        ? {
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'test', version: '1.0.0' },
            },
          }
        : answer(body);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...reply }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { methods };
}

/** Lists {@link TOOLS}, and answers each call with `callResult`. */
function server(callResult: (name: string) => Record<string, unknown>): (body: JsonRpcRequestBody) => Answer {
  return (body) =>
    body.method === 'tools/list' ? { result: { tools: TOOLS } } : { result: callResult(String(body.params?.['name'])) };
}

const DATA = { content: [{ type: 'text', text: '{"city":"Lisbon"}' }], structuredContent: { city: 'Lisbon' } };

async function connectedClient(): Promise<McpTestClient> {
  const client = McpTestClient.create({ baseUrl: BASE_URL, publicMode: true }).build();
  await client.connect();
  return client;
}

describe('ToolResultWrapper.hasToolUI()', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("is true for a result that carries its page in _meta['ui/html'], without listing the tools", async () => {
    const { methods } = stubFetch(server(() => ({ ...DATA, _meta: { 'ui/html': '<div>Lisbon</div>' } })));
    const client = await connectedClient();

    expect((await client.tools.call('weather')).hasToolUI()).toBe(true);
    expect(methods).not.toContain('tools/list');
  });

  it('is true for a tool listed with a widget resource, and lists the tools once per connection', async () => {
    const { methods } = stubFetch(server(() => DATA));
    const client = await connectedClient();

    const first = await client.tools.call('weather');
    const second = await client.tools.call('weather');
    const plain = await client.tools.call('plain');

    expect([first.hasToolUI(), second.hasToolUI(), plain.hasToolUI()]).toEqual([true, true, false]);
    expect(methods.filter((method) => method === 'tools/list')).toHaveLength(1);
    expect(first.json()).toEqual({ city: 'Lisbon' });
  });

  it("keeps its own tools/list out of the trace, so the test's call stays the last request", async () => {
    const { methods } = stubFetch(server(() => DATA));
    const client = await connectedClient();
    client.trace.clear();

    await client.tools.call('weather');

    expect(methods.filter((method) => method === 'tools/list')).toHaveLength(1);
    expect(client.trace.all().map((trace) => trace.request.method)).toEqual(['tools/call']);
    expect(client.trace.last()?.request.method).toBe('tools/call');
  });

  it('reads the list the test already ran, without listing again', async () => {
    const { methods } = stubFetch(server(() => DATA));
    const client = await connectedClient();
    await client.tools.list();

    expect((await client.tools.call('weather')).hasToolUI()).toBe(true);
    expect(methods.filter((method) => method === 'tools/list')).toHaveLength(1);
  });

  it("no longer counts a 1.x _meta['ui/component'] reference", async () => {
    stubFetch(server(() => ({ ...DATA, _meta: { 'ui/component': { type: 'react', hash: 'h', toolName: 'plain' } } })));
    const client = await connectedClient();

    expect((await client.tools.call('plain')).hasToolUI()).toBe(false);
  });

  it('is false for an error result, which lists nothing', async () => {
    const { methods } = stubFetch(server(() => ({ content: [{ type: 'text', text: 'boom' }], isError: true })));
    const client = await connectedClient();

    expect((await client.tools.call('weather')).hasToolUI()).toBe(false);
    expect(methods).not.toContain('tools/list');
  });

  it('keeps the list a tools.list() made while its own listing failed', async () => {
    let lists = 0;
    let firstListStarted!: () => void;
    let releaseFailure!: () => void;
    const started = new Promise<void>((resolve) => (firstListStarted = resolve));
    const failureGate = new Promise<void>((resolve) => (releaseFailure = resolve));
    const answer = server(() => DATA);
    stubFetch((body) => {
      if (body.method !== 'tools/list' || ++lists > 1) return answer(body);
      firstListStarted();
      return { error: { code: -32603, message: 'no list' } };
    });
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await stubbed(input, init);
      if (lists === 1 && JSON.parse(String(init?.body)).method === 'tools/list') await failureGate;
      return response;
    }) as typeof fetch;
    const client = await connectedClient();

    const call = client.tools.call('weather');
    await started;
    await client.tools.list();
    releaseFailure();

    expect((await call).hasToolUI()).toBe(true);
    expect((await client.tools.call('weather')).hasToolUI()).toBe(true);
  });

  it('is false when tools/list fails, which it tries once per connection', async () => {
    const { methods } = stubFetch((body) =>
      body.method === 'tools/list' ? { error: { code: -32603, message: 'no list' } } : { result: DATA },
    );
    const client = await connectedClient();

    expect((await client.tools.call('weather')).hasToolUI()).toBe(false);
    expect((await client.tools.call('weather')).hasToolUI()).toBe(false);
    expect(methods.filter((method) => method === 'tools/list')).toHaveLength(1);
  });
});

describe('ToolResultWrapper.json()', () => {
  const realFetch = globalThis.fetch;
  const SUMMARY = { content: [{ type: 'text', text: 'Sunny in Lisbon' }], structuredContent: { city: 'Lisbon' } };

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('returns structuredContent for a tool listed with a widget resource', async () => {
    stubFetch(server(() => SUMMARY));
    const client = await connectedClient();

    expect((await client.tools.call('weather')).json()).toEqual({ city: 'Lisbon' });
  });

  it('parses the text of an ordinary result', async () => {
    stubFetch(server(() => SUMMARY));
    const client = await connectedClient();

    const plain = await client.tools.call('plain');

    expect(() => plain.json()).toThrow(SyntaxError);
  });
});
