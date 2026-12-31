import { ResponseTooLargeError } from '@frontmcp/utils';

import { DEFAULT_MAX_RESPONSE_BYTES } from '../transport/mcp-20260728/client/mcp-stateless.client';

const LF = 0x0a;
const CR = 0x0d;

/** Counts the bytes of an event stream since its last blank line, which ends an event. A line ends with CR, LF or both. */
function eventCounter(): (chunk: Uint8Array) => number {
  let eventBytes = 0;
  let isLineEmpty = true;
  let endedWithCr = false;
  return (chunk) => {
    let largest = 0;
    let lf = chunk.indexOf(LF);
    let cr = chunk.indexOf(CR);
    for (let start = 0; start < chunk.length; ) {
      if (lf !== -1 && lf < start) lf = chunk.indexOf(LF, start);
      if (cr !== -1 && cr < start) cr = chunk.indexOf(CR, start);
      const isSecondOfCrLf = endedWithCr && lf === start;
      const end = lf === -1 || (cr !== -1 && cr < lf) ? cr : lf;
      const next = end === -1 ? chunk.length : end + 1;
      // The LF of a CRLF belongs to the line before it, and to no event after a blank line
      if (!isSecondOfCrLf || eventBytes > 0) eventBytes += next - start;
      largest = Math.max(largest, eventBytes);
      if (!isSecondOfCrLf) {
        if (isLineEmpty && end === start) eventBytes = 0;
        isLineEmpty = end !== -1;
      }
      endedWithCr = end !== -1 && end === cr;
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
