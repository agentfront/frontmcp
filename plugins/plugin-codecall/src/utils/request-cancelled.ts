// file: plugins/plugin-codecall/src/utils/request-cancelled.ts

import { PublicMcpError } from '@frontmcp/sdk';

/** What a call answers whose request was cancelled before it ended. */
export function requestCancelledError(): PublicMcpError {
  return new PublicMcpError('The request was cancelled', 'REQUEST_CANCELLED', 499);
}

/**
 * What `wait` gives, or REQUEST_CANCELLED as soon as `signal` aborts, for a wait that takes no signal of its own (a
 * question to a person). A wait not begun when the signal aborted never begins.
 */
export async function untilCancelled<T>(signal: AbortSignal | undefined, wait: () => Promise<T>): Promise<T> {
  if (!signal) return wait();
  if (signal.aborted) throw requestCancelledError();
  let onAbort = (): void => undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(requestCancelledError());
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([wait(), cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
