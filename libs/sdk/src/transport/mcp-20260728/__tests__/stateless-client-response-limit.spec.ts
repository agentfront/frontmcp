/**
 * The 2026-07-28 client reads at most `maxResponseBytes` of one answer, or of one event of an event stream.
 */
import { DEFAULT_MAX_RESPONSE_BYTES, McpStatelessClient, McpStatelessError } from '../client/mcp-stateless.client';

/** A fetch that answers with `chunks` as a body of `contentType`, and records whether the body was cancelled. */
function streamingFetch(
  contentType: string,
  chunks: string[],
  status = 200,
): { fetchImpl: typeof fetch; cancelled: () => boolean } {
  let cancelled = false;
  const fetchImpl = (async () => {
    const encoder = new TextEncoder();
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(body, { status, headers: { 'content-type': contentType } });
  }) as typeof fetch;
  return { fetchImpl, cancelled: () => cancelled };
}

const answer = (result: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', id: 1, result });

describe('McpStatelessClient — maxResponseBytes', () => {
  it('defaults to 16 MiB', () => {
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(16 * 1024 * 1024);
  });

  it('reads a JSON answer within the limit', async () => {
    const { fetchImpl } = streamingFetch('application/json', [answer({ tools: [] })]);
    const client = new McpStatelessClient({ url: 'http://remote.test/', fetchImpl, maxResponseBytes: 1024 });

    await expect(client.request('tools/list')).resolves.toEqual({ tools: [] });
  });

  it('stops reading a JSON answer past the limit and rejects', async () => {
    const { fetchImpl, cancelled } = streamingFetch('application/json', [
      '{"jsonrpc":"2.0","id":1,"result":{"pad":"',
      ...Array.from({ length: 10 }, () => 'a'.repeat(512)),
      '"}}',
    ]);
    const client = new McpStatelessClient({ url: 'http://remote.test/', fetchImpl, maxResponseBytes: 1024 });

    await expect(client.request('tools/list')).rejects.toBeInstanceOf(McpStatelessError);
    expect(cancelled()).toBe(true);
  });

  it('stops reading an error past the limit of its call and still names the HTTP status', async () => {
    const { fetchImpl, cancelled } = streamingFetch('text/plain', Array(10).fill('a'.repeat(512)), 503);
    const client = new McpStatelessClient({ url: 'http://remote.test/', fetchImpl });

    await expect(client.request('tools/list', {}, { maxResponseBytes: 1024 })).rejects.toMatchObject({
      name: 'McpStatelessError',
      message: 'HTTP 503',
      http: { status: 503 },
    });
    expect(cancelled()).toBe(true);
  });

  it('reads an error within the limit of its call', async () => {
    const { fetchImpl } = streamingFetch('text/plain', ['starting'], 503);
    const client = new McpStatelessClient({ url: 'http://remote.test/', fetchImpl });

    await expect(client.request('tools/list', {}, { maxResponseBytes: 1024 })).rejects.toThrow('HTTP 503: starting');
  });

  it('reads an event stream whose events each fit, however long the stream', async () => {
    const notification = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { pad: 'a'.repeat(600) } })}\n\n`;
    const { fetchImpl } = streamingFetch('text/event-stream', [
      notification,
      notification,
      notification,
      `event: message\ndata: ${answer({ tools: [] })}\n\n`,
    ]);
    const notifications: string[] = [];
    const client = new McpStatelessClient({
      url: 'http://remote.test/',
      fetchImpl,
      maxResponseBytes: 1024,
      onNotification: (message) => notifications.push(message.method),
    });

    await expect(client.request('tools/list')).resolves.toEqual({ tools: [] });
    expect(notifications).toHaveLength(3);
  });

  it('stops reading an event stream whose event passes the limit and rejects', async () => {
    const { fetchImpl, cancelled } = streamingFetch('text/event-stream', [
      'event: message\ndata: ',
      ...Array.from({ length: 10 }, () => 'a'.repeat(512)),
      '\n\n',
    ]);
    const client = new McpStatelessClient({ url: 'http://remote.test/', fetchImpl, maxResponseBytes: 1024 });

    await expect(client.request('tools/list')).rejects.toBeInstanceOf(McpStatelessError);
    expect(cancelled()).toBe(true);
  });

  it('stops reading an event stream whose event passes the limit in UTF-8 bytes, though not in characters', async () => {
    const { fetchImpl, cancelled } = streamingFetch('text/event-stream', [
      'event: message\ndata: ',
      '\u20ac'.repeat(200),
      '\u20ac'.repeat(200),
      '\n\n',
    ]);
    const client = new McpStatelessClient({ url: 'http://remote.test/', fetchImpl, maxResponseBytes: 1024 });

    await expect(client.request('tools/list')).rejects.toBeInstanceOf(McpStatelessError);
    expect(cancelled()).toBe(true);
  });

  it('rejects an event past the limit that arrives whole in one chunk', async () => {
    const event = `event: message\ndata: ${answer({ pad: 'a'.repeat(2048) })}\n\n`;
    const { fetchImpl, cancelled } = streamingFetch('text/event-stream', [
      event,
      `event: message\ndata: ${answer({ tools: [] })}\n\n`,
    ]);
    const client = new McpStatelessClient({ url: 'http://remote.test/', fetchImpl, maxResponseBytes: 1024 });

    await expect(client.request('tools/list')).rejects.toBeInstanceOf(McpStatelessError);
    expect(cancelled()).toBe(true);
  });

  it('reads events that each fit when several arrive in one chunk', async () => {
    const notification = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { pad: 'a'.repeat(600) } })}\n\n`;
    const { fetchImpl } = streamingFetch('text/event-stream', [
      notification + notification + `event: message\ndata: ${answer({ tools: [] })}\n\n`,
    ]);
    const notifications: string[] = [];
    const client = new McpStatelessClient({
      url: 'http://remote.test/',
      fetchImpl,
      maxResponseBytes: 1024,
      onNotification: (message) => notifications.push(message.method),
    });

    await expect(client.request('tools/list')).resolves.toEqual({ tools: [] });
    expect(notifications).toHaveLength(2);
  });
});
