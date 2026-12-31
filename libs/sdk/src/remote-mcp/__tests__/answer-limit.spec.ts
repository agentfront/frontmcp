import { ResponseTooLargeError } from '@frontmcp/utils';

import { withAnswerLimit } from '../answer-limit';

/** Reads an answer sent as `chunks` through a limit of 10 bytes. */
async function read(contentType: string, chunks: string[]): Promise<{ text: string; cancelled: boolean }> {
  let cancelled = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
    cancel: () => void (cancelled = true),
  });
  const fetchImpl = async () => new Response(body, { headers: { 'content-type': contentType } });
  const response = await withAnswerLimit(fetchImpl as typeof fetch, 10)('http://127.0.0.1/mcp');
  const text = await response.text().catch((error: unknown) => {
    if (error instanceof ResponseTooLargeError) return 'too large';
    throw error;
  });
  return { text, cancelled };
}

describe('withAnswerLimit', () => {
  it('reads an answer up to the limit', async () => {
    expect(await read('application/json', ['12345', '67890'])).toEqual({ text: '1234567890', cancelled: false });
  });

  it('stops at a longer answer and closes it', async () => {
    expect(await read('application/json', ['12345', '678901', 'never'])).toEqual({
      text: 'too large',
      cancelled: true,
    });
    // Blank lines end no part of an answer that is no event stream
    expect((await read('application/json', ['[1,\n\n', '2,\n\n', '3]'])).text).toBe('too large');
  });

  it.each([
    ['LF', ['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n']],
    ['CRLF', ['data:1\r\n\r', '\ndata:2\r', '\n\r\n']],
    ['CR', ['data:1\r\r', 'data:2\r', '\rdata:3\r\r']],
    ['CR, all in one chunk', ['data:1\r\rdata:2\r\rdata:3\r\r']],
    ['CRLF, all in one chunk', ['data:1\r\n\r\ndata:2\r\n\r\n']],
    ['one after the other', ['data:1\r\r', 'data:2\n\n', 'data:3\r\n\r\n', 'data:4\n\r']],
    ['LF, all in one chunk', ['data: 1\n\ndata: 2\n\ndata: 3\n\n']],
  ])('reads an event stream while each event is within the limit (%s)', async (_ends, chunks) => {
    expect((await read('text/event-stream; charset=utf-8', [...chunks])).text).toBe(chunks.join(''));
  });

  it.each([
    ['one line', ['data: 1\n\n', 'data: 12', '34567']],
    ['several lines', ['data: 1\n', 'data: 2\n', 'data: 3\n']],
    ['several lines that end with CR', ['data:1\r', 'data:2\r', 'data:3\r']],
    ['several lines that end with CRLF', ['data:1\r', '\nx\r\n']],
    ['lines of one character between them', ['data:1\n', 'x\n', 'data:2\n']],
  ])('stops at a longer event and closes the stream (%s)', async (_kind, chunks) => {
    expect((await read('text/event-stream', [...chunks, 'never'])).text).toBe('too large');
  });

  it('keeps the status, the headers and the address of the answer', async () => {
    const answer = Object.defineProperty(new Response('gone', { status: 410, headers: { 'x-a': 'b' } }), 'url', {
      value: 'http://127.0.0.1/moved',
    });
    const response = await withAnswerLimit((async () => answer) as typeof fetch)('http://127.0.0.1/mcp');

    expect([response.status, response.headers.get('x-a'), response.url]).toEqual([410, 'b', 'http://127.0.0.1/moved']);
    expect(await response.text()).toBe('gone');
  });
});
