/** The members of a Node host's response read here; a request over stdio or on a web runtime has no such response. */
interface ClosingResponse {
  destroyed?: boolean;
  on?(event: 'close', listener: () => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
}

/** What tells that a client cancelled its request: a web `Request` it closes, or the origin of a stdio message. */
interface CancellableRequest {
  signal?: AbortSignal;
}

/** How long a request of protocol 2026-07-28 is wanted. */
export interface RequestCancellation {
  /** Aborts when the client cancels the request, until {@link answered} is called. */
  readonly signal: AbortSignal;
  /** Ends the request as if its client had cancelled it. */
  cancel(): void;
  /** The request's work settled: what the client closes from now on cancels nothing. */
  answered(): void;
  /** `frames` of a streamed answer; a reader that leaves them before their end cancels the request. */
  watch(frames: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
}

/**
 * Watches a request in work for its client's cancellation: over HTTP the client closes it, which `response` tells on a
 * Node host and the signal of `request` on a web runtime; over stdio it sends `notifications/cancelled`, which aborts
 * the signal of `request` too.
 */
export function watchRequestCancellation(response: unknown, request?: CancellableRequest): RequestCancellation {
  const controller = new AbortController();
  const host = (response ?? {}) as ClosingResponse;
  let watching = true;
  // Reads the reason through `request`, which keeps it alive: a web `Request` that is collected stops telling
  const cancel = () => {
    if (!watching) return;
    answered();
    controller.abort(request?.signal?.reason);
  };
  const answered = () => {
    watching = false;
    host.off?.('close', cancel);
    request?.signal?.removeEventListener('abort', cancel);
  };

  host.on?.('close', cancel);
  request?.signal?.addEventListener('abort', cancel, { once: true });
  if (host.destroyed || request?.signal?.aborted) cancel();

  return {
    signal: controller.signal,
    cancel,
    answered,
    watch: (frames) => ({
      [Symbol.asyncIterator]() {
        const source = frames[Symbol.asyncIterator]();
        return {
          next: () => source.next(),
          return: async () => {
            cancel();
            return (await source.return?.()) ?? { value: undefined, done: true };
          },
        };
      },
    }),
  };
}
