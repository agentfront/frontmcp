/**
 * The scope the requests for client input of the running code are keyed in (protocol 2026-07-28), tracked per async
 * call chain.
 *
 * The MRTR exchange keys each request by its place among the call's requests of its kind (`elicitation-1`, ...), and
 * a retry lines its answers up by those keys. Code that runs several calls in one request, in parallel or in an order
 * a retry may change, runs each in its own scope, so each call's requests get keys of their own
 * (`<scope>/elicitation-1`) that never take another call's answer.
 */
import { AsyncLocalStorage } from '@frontmcp/utils';

const inputScopes = new AsyncLocalStorage<string>();

/**
 * Runs `fn` with its requests for client input keyed under `scope`, inside the scope it runs in (`outer/scope`). The
 * same scope on a retry gives the same keys, so a scope must name the call, not the attempt.
 */
export function runInInputScope<T>(scope: string, fn: () => T): T {
  const outer = inputScopes.getStore();
  return inputScopes.run(outer === undefined ? scope : `${outer}/${scope}`, fn);
}

/** The scope the calling code's requests for client input are keyed in, or undefined outside one. */
export function getInputScope(): string | undefined {
  return inputScopes.getStore();
}
