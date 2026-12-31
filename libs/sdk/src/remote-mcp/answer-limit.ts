import { ResponseTooLargeError } from '@frontmcp/utils';

import { DEFAULT_MAX_RESPONSE_BYTES } from '../transport/mcp-20260728/client/mcp-stateless.client';

const LF = 0x0a;
const CR = 0x0d;

/** Counts the bytes of an event stream since its last blank line, which ends an event. */
function eventCounter(): (chunk: Uint8Array) => number {
  let eventBytes = 0;
  let lineBytes = 0;
  let firstOfLine = 0;
  return (chunk) => {
    let largest = 0;
    for (let start = 0; start < chunk.length; ) {
      const newline = chunk.indexOf(LF, start);
      const next = newline === -1 ? chunk.length : newline + 1;
      if (lineBytes === 0) firstOfLine = chunk[start];
      lineBytes += next - start;
      eventBytes += next - start;
      largest = Math.max(largest, eventBytes);
      if (newline !== -1) {
        if (lineBytes === 1 || (lineBytes === 2 && firstOfLine === CR)) eventBytes = 0;
        lineBytes = 0;
      }
      start = next;
    }
    return largest;
  };
}

function byteCounter(): (chunk: Uint8Array) => number {
  let bytes = 0;
  return (chunk) => (bytes += chunk.length);
}

/**
 * `fetch` whose answers are read up to `maxBytes` (16 MiB): the whole body, or each event of an event stream. One byte
 * more fails the body with a {@link ResponseTooLargeError} and closes the connection.
 */
export function withAnswerLimit(fetchImpl: typeof fetch, maxBytes = DEFAULT_MAX_RESPONSE_BYTES): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!response.body) return response;
    const isEventStream = response.headers.get('content-type')?.includes('text/event-stream') === true;
    const count = isEventStream ? eventCounter() : byteCounter();
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (count(chunk) > maxBytes) throw new ResponseTooLargeError(maxBytes);
        controller.enqueue(chunk);
      },
    });
    const { status, statusText, headers, url, redirected } = response;
    // A new `Response` has no `url`, which the SSE client reads after a redirect
    return Object.defineProperties(new Response(response.body.pipeThrough(limiter), { status, statusText, headers }), {
      url: { value: url },
      redirected: { value: redirected },
    });
  };
}
