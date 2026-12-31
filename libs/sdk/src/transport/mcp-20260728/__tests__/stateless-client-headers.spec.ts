/** What the 2026-07-28 client writes into the headers and `_meta` of its requests. */
import { negotiateRemoteProtocol } from '../../../remote-mcp/mcp-stateless-client.adapter';
import {
  McpStatelessClient,
  McpStatelessError,
  TASKS_CLIENT_CAPABILITY,
  type McpStatelessClientOptions,
} from '../client/mcp-stateless.client';

interface SentRequest {
  method: string;
  headers: Record<string, string>;
  params: Record<string, unknown>;
}
type Answer = { result: object } | { error: { code: number; message: string } };

const marked = (header: string) => ({
  type: 'object',
  properties: { region: { type: 'string', 'x-mcp-header': header } },
});

/** A client of a server that answers as `answer` says, and the requests it sent. */
function clientOf(answer: (request: SentRequest) => Answer, options: Partial<McpStatelessClientOptions> = {}) {
  const sent: SentRequest[] = [];
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const request = { method, params, headers: Object.fromEntries(new Headers(init?.headers)) };
    sent.push(request);
    const body = answer(request);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }), {
      status: 'error' in body ? 400 : 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { client: new McpStatelessClient({ url: 'http://server.test/', fetchImpl, ...options }), sent };
}

describe('McpStatelessClient: headers', () => {
  it('names the task in every request about one', async () => {
    const task = { taskId: 't-1', status: 'working', ttlMs: 60_000, pollIntervalMs: 100 };
    const states = [
      { ...task, status: 'input_required', inputRequests: { agree: { method: 'elicitation/create', params: {} } } },
      { ...task, status: 'completed', result: { content: [] } },
    ];
    const { client, sent } = clientOf(
      ({ method }) => {
        if (method === 'tools/call') return { result: { resultType: 'task', ...task } };
        return { result: method === 'tasks/get' ? (states.shift() ?? {}) : {} };
      },
      {
        capabilities: TASKS_CLIENT_CAPABILITY,
        handlers: { onElicit: () => ({ action: 'accept', content: {} }) },
      },
    );

    await client.callTool('report');
    await client.cancelTask('t-1');

    expect(sent.map(({ method, headers }) => [method, headers['mcp-name']])).toEqual([
      ['tools/call', 'report'],
      ['tasks/get', 't-1'],
      ['tasks/update', 't-1'],
      ['tasks/get', 't-1'],
      ['tasks/cancel', 't-1'],
    ]);
  });

  it.each(['events/poll', 'events/stream', 'events/subscribe', 'events/unsubscribe'])(
    'repeats the marked arguments of %s, once the event types are listed',
    async (method) => {
      const { client, sent } = clientOf(({ method: asked }) => ({
        result: asked === 'events/list' ? { events: [{ name: 'incident', inputSchema: marked('Region') }] } : {},
      }));

      await client.listEvents();
      await client.request(method, { name: 'incident', arguments: { region: 'west' } });

      expect(sent[1].headers).toMatchObject({ 'mcp-name': 'incident', 'mcp-param-region': 'west' });
    },
  );

  it('leaves out an event type whose annotation is invalid, and keeps a tool of the same name apart', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { client, sent } = clientOf(({ method }) => ({
      result:
        method === 'events/list'
          ? {
              events: [
                { name: 'a', inputSchema: marked('not a token') },
                { name: 'b', inputSchema: marked('B') },
              ],
            }
          : { tools: [{ name: 'b', inputSchema: marked('OfTool') }] },
    }));

    expect((await client.listEvents()).map(({ name }) => name)).toEqual(['b']);
    await client.listTools();
    await client.callTool('b', { region: 'west' });

    expect(sent[2].headers).toHaveProperty('mcp-param-oftool', 'west');
    expect(sent[2].headers).not.toHaveProperty('mcp-param-b');
  });

  it('uses a schema registered without a list', async () => {
    const { client, sent } = clientOf(() => ({ result: {} }));

    expect(client.registerInputSchema('events', 'incident', marked('Region'))).toEqual({ valid: true });
    expect(client.registerInputSchema('events', 'other', marked(''))).toMatchObject({ valid: false });
    await client.request('events/poll', { name: 'incident', arguments: { region: 'west' } });

    expect(sent[0].headers).toHaveProperty('mcp-param-region', 'west');
  });

  it('lists the tools again when its headers are refused, and calls once more with the new schema', async () => {
    const { client, sent } = clientOf(({ method, headers }) => {
      if (method === 'tools/list') return { result: { tools: [{ name: 'query', inputSchema: marked('Region') }] } };
      if (headers['mcp-param-region']) return { result: { content: [] } };
      return { error: { code: -32020, message: 'Header mismatch' } };
    });

    await expect(client.callTool('query', { region: 'west' })).resolves.toEqual({ content: [] });
    expect(sent.map(({ method }) => method)).toEqual(['tools/call', 'tools/list', 'tools/call']);
  });

  it('asks for nothing more once the caller gave up while the tools were listed again', async () => {
    const caller = new AbortController();
    const { client, sent } = clientOf(({ method, params }) => {
      if (method !== 'tools/list') return { error: { code: -32020, message: 'Header mismatch' } };
      caller.abort(new Error('caller gave up'));
      return { result: { tools: [], nextCursor: `${params['cursor'] ?? ''}+` } };
    });

    await expect(client.callTool('query', { region: 'west' }, { signal: caller.signal })).rejects.toThrow(
      'caller gave up',
    );
    expect(sent.map(({ method }) => method)).toEqual(['tools/call', 'tools/list']);
  });

  it('calls the handlers of a class as its methods', async () => {
    class Desk {
      private readonly name = 'dana';
      onElicit() {
        return { action: 'accept' as const, content: { name: this.name } };
      }
    }
    const { client, sent } = clientOf(({ params }) =>
      params['inputResponses']
        ? { result: { content: [] } }
        : {
            result: {
              resultType: 'input_required',
              inputRequests: { who: { method: 'elicitation/create', params: {} } },
            },
          },
    );

    await client.callTool('query', {}, { handlers: new Desk() });

    expect(sent.at(-1)?.params['inputResponses']).toEqual({ who: { action: 'accept', content: { name: 'dana' } } });
  });

  it('gives the refusal back when the list says nothing new', async () => {
    const { client, sent } = clientOf(({ method }) =>
      method === 'tools/list'
        ? { result: { tools: [{ name: 'query', inputSchema: marked('Region') }] } }
        : { error: { code: -32020, message: 'Header mismatch' } },
    );
    await client.listTools();

    await expect(client.callTool('query', { region: 'west' })).rejects.toEqual(
      expect.objectContaining({ code: -32020, message: 'Header mismatch' }),
    );
    expect(sent.map(({ method }) => method)).toEqual(['tools/list', 'tools/call', 'tools/list']);
  });

  it('calls once more when another listing brought the new schema while the call was under way', async () => {
    let serverLists = marked('Area');
    const { client, sent } = clientOf(({ method, headers }) => {
      if (method === 'tools/list') return { result: { tools: [{ name: 'query', inputSchema: serverLists }] } };
      if (headers['mcp-param-region']) return { result: { content: [] } };
      return { error: { code: -32020, message: 'Header mismatch' } };
    });
    await client.listTools();
    serverLists = marked('Region');

    const call = client.callTool('query', { region: 'west' });
    client.registerInputSchema('tools', 'query', serverLists);

    await expect(call).resolves.toEqual({ content: [] });
    expect(sent.filter(({ method }) => method === 'tools/call')).toHaveLength(2);
  });

  it('does not call again once the list has the tool with an invalid annotation', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let serverLists = marked('Region');
    const { client, sent } = clientOf(({ method }) =>
      method === 'tools/list'
        ? { result: { tools: [{ name: 'query', inputSchema: serverLists }] } }
        : { error: { code: -32020, message: 'Header mismatch' } },
    );
    await client.listTools();
    serverLists = marked('not a token');

    await expect(client.callTool('query', { region: 'west' })).rejects.toMatchObject({ code: -32020 });
    expect(sent.map(({ method }) => method)).toEqual(['tools/list', 'tools/call', 'tools/list']);
  });

  it('leaves a name that is no text to the server', async () => {
    const { client, sent } = clientOf(() => ({ error: { code: -32602, message: 'Invalid name' } }));
    const name = { toString: null };

    await expect(client.request('tools/call', { name })).rejects.toMatchObject({ code: -32602 });
    expect(sent[0].params['name']).toEqual(name);
  });

  it('does not send a call again that failed for another reason', async () => {
    const { client, sent } = clientOf(() => ({ error: { code: -32603, message: 'Failed' } }));
    await expect(client.callTool('query')).rejects.toBeInstanceOf(McpStatelessError);
    expect(sent).toHaveLength(1);
  });

  it('refuses a configured header it writes itself, also for a remote asked for its protocol version', async () => {
    const headers = { 'mcp-method': 'tools/list' };
    expect(() => new McpStatelessClient({ url: 'http://server.test/', headers })).toThrow('The header "mcp-method"');
    await expect(negotiateRemoteProtocol('http://server.test/', 'auto', headers)).rejects.toThrow('"mcp-method"');
  });
});

describe('McpStatelessClient: a refusal that is no JSON-RPC error', () => {
  it.each(['{"error":"forbidden"}', '{"error":null}', '{"error":{"reason":"forbidden"}}', 'null'])(
    'tells the status and the body of %s',
    async (body) => {
      const fetchImpl = (async () => new Response(body, { status: 403 })) as typeof fetch;
      const client = new McpStatelessClient({ url: 'http://server.test/', fetchImpl });

      const refusal = await client.discover().catch((error: unknown) => error);

      expect(refusal).toMatchObject({ code: -32603, message: `HTTP 403: ${body}`, http: { status: 403 } });
    },
  );
});

describe('McpStatelessClient: _meta', () => {
  it("keeps the caller's own keys, and writes what the connection says itself", async () => {
    const { client, sent } = clientOf(() => ({ result: {} }), { capabilities: { elicitation: {} } });

    await client.request('tools/call', {
      name: 'report',
      _meta: {
        progressToken: 7,
        traceparent: '00-a-b-01',
        'io.modelcontextprotocol/clientCapabilities': { sampling: {} },
        'io.modelcontextprotocol/protocolVersion': '2025-11-25',
        'io.modelcontextprotocol/logLevel': 'debug',
      },
    });

    expect(sent[0].params['_meta']).toEqual({
      progressToken: 7,
      traceparent: '00-a-b-01',
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': expect.any(Object),
      'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
    });
  });
});
