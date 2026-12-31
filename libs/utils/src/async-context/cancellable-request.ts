import { AsyncLocalStorage, getAsyncContextMode } from '#async-context';

import { hasEdgeGlobalScope } from '../env/edge-scope';

/** The part of a Worker's `ctx` that keeps work going after the request's answer, or after its caller left. */
interface PlatformContext {
  waitUntil?(work: Promise<unknown>): void;
}

/** Belongs to the platform's request, not to a FrontMCP one, so code that leaves its FrontMCP request keeps it. */
const cancellableRequests = new AsyncLocalStorage<PlatformContext>();

/**
 * Runs `fn` in a request whose work an edge runtime cancels once its caller leaves, or after it answered; elsewhere it
 * only calls `fn`. A Durable Object cancels no work, so its requests don't run here.
 * @internal
 */
export function runCancellable<R>(ctx: PlatformContext | undefined, fn: () => R): R {
  return hasEdgeGlobalScope() && getAsyncContextMode() === 'native' ? cancellableRequests.run(ctx ?? {}, fn) : fn();
}

/** Whether the calling code runs in {@link runCancellable}, on an edge runtime. */
export function isInCancellableRequest(): boolean {
  return cancellableRequests.getStore() !== undefined;
}

let isRefusalReported = false;

/** Says once why work ends with its request: the server serves on. */
function reportRefusal(error: unknown): void {
  if (isRefusalReported) return;
  isRefusalReported = true;
  console.warn(
    "[frontmcp] waitUntil() refused the work that requests share, so it ends with the request that started it. Pass the handler the Worker's own ctx, not a copy of its methods.",
    error,
  );
}

/** Lets `work` go on after the request ended, for as long as the platform allows. */
export function outliveRequest(work: Promise<unknown>): void {
  const settled = work.catch(() => undefined);
  try {
    cancellableRequests.getStore()?.waitUntil?.(settled);
  } catch (error) {
    reportRefusal(error);
  }
}
