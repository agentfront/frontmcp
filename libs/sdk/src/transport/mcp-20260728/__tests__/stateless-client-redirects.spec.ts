/**
 * The 2026-07-28 client follows a 307 or 308 within the server's origin, and answers a redirect anywhere else with
 * an error that names the address, so the remote's `url` can be set to it.
 */
import { McpStatelessClient, McpStatelessError } from '../client/mcp-stateless.client';

interface SentRequest {
  url: string;
  headers: Headers;
}

/** A fetch on which `/old` redirects with `status` to `location`, and `/mcp` answers `tools/call`. */
function redirectingFetch(status: number, location: string) {
  const sent: SentRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, headers: new Headers(init?.headers) });
    if (url === 'http://remote.test/old') return new Response(null, { status, headers: { location } });
    const body = JSON.parse(String(init?.body)) as { id: number };
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { fetchImpl, sent };
}

describe('McpStatelessClient — redirects', () => {
  it.each([307, 308])('follows a %i to another path of the same origin with its headers', async (status) => {
    const { fetchImpl, sent } = redirectingFetch(status, '/mcp');
    const client = new McpStatelessClient({
      url: 'http://remote.test/old',
      headers: { 'x-api-key': 'key-1' },
      fetchImpl,
    });

    await expect(client.callTool('lookup', {})).resolves.toEqual(
      expect.objectContaining({ content: expect.any(Array) }),
    );
    expect(sent.map((request) => request.url)).toEqual(['http://remote.test/old', 'http://remote.test/mcp']);
    expect(sent[1]?.headers.get('x-api-key')).toBe('key-1');
  });

  it.each([302, 307, 308])(
    'answers a %i to another origin with an error naming it, and sends nothing there',
    async (status) => {
      const { fetchImpl, sent } = redirectingFetch(status, 'https://moved.test/mcp');
      const client = new McpStatelessClient({ url: 'http://remote.test/old', fetchImpl });

      const failure = await client.callTool('lookup', {}).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(McpStatelessError);
      expect((failure as Error).message).toContain('redirects to https://moved.test, which is not followed');
      expect(sent.map((request) => request.url)).toEqual(['http://remote.test/old']);
    },
  );

  it('releases the answer of a subscriptions/listen that redirects to another origin', async () => {
    let cancelled = false;
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('moved'));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 307, headers: { location: 'https://moved.test/mcp' } },
      )) as typeof fetch;
    const client = new McpStatelessClient({ url: 'http://remote.test/old', fetchImpl });

    await expect(client.listen({ toolsListChanged: true }, () => undefined)).rejects.toBeInstanceOf(McpStatelessError);
    expect(cancelled).toBe(true);
  });
});

describe('McpStatelessClient — an HTTP error', () => {
  const url = 'http://remote.test/keys/k-12345678/mcp';
  const failureOf = (body: object) =>
    new McpStatelessClient({ url, fetchImpl: async () => Response.json(body, { status: 404 }) })
      .callTool('lookup', {})
      .catch((error: McpStatelessError) => error);

  it.each([{ error: `No route ${url}` }, { error: { code: 404, message: 'No route /keys/k-12345678/mcp' } }])(
    'is told with its status and without the path of the address where it is not JSON-RPC: %j',
    async (body) => {
      const failure = await failureOf(body);

      expect(failure).toMatchObject({ code: -32603, message: expect.stringMatching(/^HTTP 404: .*No route/) });
      expect(failure).not.toMatchObject({ message: expect.stringContaining('k-12345678') });
    },
  );

  it('is the error of the server where it is JSON-RPC', async () => {
    const error = { code: -32602, message: 'No such tool' };

    expect(await failureOf({ jsonrpc: '2.0', id: 1, error })).toMatchObject(error);
  });
});
