/**
 * A FrontMCP 2.0 server refuses a request on the MCP endpoint with an HTTP error whose body is the JSON-RPC error
 * (`data.code` says which), on 2025 sessions as on 2026-07-28 (#1704). The transport hands that error to the test, so
 * `toBeError('SESSION_NOT_FOUND')` can read it. A 401 or 403 stays `HTTP 401` / `HTTP 403`, which the client's
 * authentication handling reads, and a body that is not JSON-RPC stays wrapped with the response text.
 */
import { StreamableHttpTransport } from '../streamable-http.transport';

const BASE_URL = 'http://localhost:3007';

const SESSION_NOT_FOUND = {
  jsonrpc: '2.0',
  id: 4,
  error: { code: -32600, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND', errorId: 'err_1' } },
};

function stubServer(status: number, body: string, headers: Record<string, string> = {}): void {
  globalThis.fetch = (async () =>
    new Response(body, {
      status,
      statusText: status === 404 ? 'Not Found' : status === 401 ? 'Unauthorized' : 'Error',
      headers: { 'content-type': 'application/json', ...headers },
    })) as typeof fetch;
}

async function connected(): Promise<StreamableHttpTransport> {
  const transport = new StreamableHttpTransport({ baseUrl: BASE_URL, publicMode: true });
  await transport.connect();
  return transport;
}

describe('StreamableHttpTransport, a request the server refuses', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('returns the JSON-RPC error of a 2025-session refusal, data.code included', async () => {
    stubServer(404, JSON.stringify(SESSION_NOT_FOUND));
    const transport = await connected();

    const response = await transport.request({ jsonrpc: '2.0', id: 4, method: 'tools/list' });

    expect(response.error).toEqual(SESSION_NOT_FOUND.error);
  });

  it('keeps a 401 as HTTP 401, whatever its body', async () => {
    stubServer(401, JSON.stringify({ jsonrpc: '2.0', id: 4, error: { code: -32001, message: 'Unauthorized' } }), {
      'www-authenticate': 'Bearer',
    });
    const transport = await connected();

    const response = await transport.request({ jsonrpc: '2.0', id: 4, method: 'tools/list' });

    expect(response.error).toMatchObject({ code: -32000, message: 'HTTP 401: Unauthorized' });
  });

  it('wraps a body that is not JSON-RPC with the response text', async () => {
    stubServer(404, '{"error":"Not Found","entryPaths":["/mcp"]}');
    const transport = await connected();

    const response = await transport.request({ jsonrpc: '2.0', id: 4, method: 'tools/list' });

    expect(response.error).toEqual({
      code: -32000,
      message: 'HTTP 404: Not Found',
      data: '{"error":"Not Found","entryPaths":["/mcp"]}',
    });
  });
});
