/**
 * The scope the requests for client input of the running code are keyed in (protocol 2026-07-28), tracked per async
 * call chain.
 *
 * The MRTR exchange keys each request by its place among the call's requests of its kind (`elicitation-1`, ...), and
 * a retry lines its answers up by those keys. Code that runs several calls in one request, in parallel or in an order
 * a retry may change, runs each in its own scope, so each call's requests get keys of their own
 * (`<scope>/elicitation-1`) that never take another call's answer. `this.callTool()` and an agent's tool calls run in
 * one without being told ({@link runCallInInputScope}).
 */
import { createRequestStore } from '@frontmcp/utils';

import type { FrontMcpContext } from './frontmcp-context';

const inputScopes = createRequestStore<string>();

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

/**
 * Runs `fn`, a call of the tool `name` with `args` made while the request of `context` is served, with its requests for
 * client input keyed under that call: `tool:<name>:<n>/elicitation-1`. A retry finds the call by its tool and
 * arguments. One whose arguments change on each run finds the answers to the questions it asks again, unless `exact`
 * says that the arguments are not the server's own: then it is another call, which asks anew. Outside a request of
 * protocol 2026-07-28 it only runs `fn`.
 */
export function runCallInInputScope<T>(
  context: FrontMcpContext | undefined,
  name: string,
  args: unknown,
  fn: () => T,
  exact = false,
): T {
  const scope = context?.getMrtrExchange()?.callScope?.({ prefix: `tool:${name}:`, name, args, exact });
  return scope === undefined ? fn() : runInInputScope(scope, fn);
}
