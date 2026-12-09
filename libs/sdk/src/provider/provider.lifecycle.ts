import { tokenName, type Token } from '@frontmcp/di';

import type { FrontMcpLogger, OnBootstrap, OnReady, OnSessionEnd, OnShutdown } from '../common';
import { ProviderBootstrapError } from '../errors';

export const DEFAULT_SHUTDOWN_HOOK_TIMEOUT_MS = 3_000;

export type LifecycleLogger = Pick<FrontMcpLogger, 'warn' | 'error'>;

type LifecycleHooks = Partial<OnBootstrap & OnReady & OnShutdown & OnSessionEnd>;

export interface LifecycleEntry {
  token: Token;
  instance: LifecycleHooks;
}

/** A `@Duty` or `@Worker` provider's background work, which stops and starts again without the provider's own hooks. */
export interface BackgroundLifecycle {
  /** Stop the work and release its lease, without `onShutdown()`; it stays stopped until `resumeBackground()`. */
  stopBackground(): Promise<void>;
  /** Start again the work `stopBackground()` stopped, once that stop ended; do nothing otherwise. */
  resumeBackground(): Promise<void>;
}

/** An instance the registries of one tree share: how many hold it, and its single `onBootstrap()` run. */
export interface SharedLifecycle {
  holders: number;
  bootstrapped: Promise<void>;
}

const HOOK_NAMES = ['onBootstrap', 'onReady', 'onShutdown', 'onSessionEnd'] as const;

/** The instance, when it declares at least one lifecycle hook. */
export function lifecycleHooksOf(value: unknown): LifecycleHooks | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  return HOOK_NAMES.some((name) => typeof candidate[name] === 'function') ? (value as LifecycleHooks) : undefined;
}

export async function bootstrapProvider({ token, instance }: LifecycleEntry): Promise<void> {
  try {
    await instance.onBootstrap?.();
  } catch (error) {
    throw new ProviderBootstrapError(tokenName(token), error);
  }
}

/** Run each entry's `onReady()` in order, logging the ones that throw; resolves to what they threw. */
export async function readyProviders(entries: readonly LifecycleEntry[], logger: LifecycleLogger): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const { token, instance } of entries) {
    try {
      await instance.onReady?.();
    } catch (error) {
      logger.error(`Provider "${tokenName(token)}" failed in onReady(): ${messageOf(error)}`);
      failures.push(error);
    }
  }
  return failures;
}

export async function shutdownProviders(
  entries: readonly LifecycleEntry[],
  timeoutMs: number,
  logger: LifecycleLogger,
): Promise<void> {
  for (const { token, instance } of [...entries].reverse()) {
    const onShutdown = instance.onShutdown;
    if (typeof onShutdown !== 'function') continue;
    try {
      if (await outlasts(() => onShutdown.call(instance), timeoutMs)) {
        logger.warn(`Provider "${tokenName(token)}" onShutdown() did not finish within ${timeoutMs} ms`);
      }
    } catch (error) {
      logger.warn(`Provider "${tokenName(token)}" failed in onShutdown(): ${messageOf(error)}`);
    }
  }
}

/**
 * Run each entry's `onSessionEnd(sessionId)`, one at a time, each within `timeoutMs`; a hook that throws or outlasts it is
 * logged and the next one runs.
 */
export async function endSessionOnProviders(
  entries: readonly LifecycleEntry[],
  sessionId: string,
  timeoutMs: number,
  logger: LifecycleLogger,
): Promise<void> {
  for (const { token, instance } of entries) {
    const onSessionEnd = instance.onSessionEnd;
    if (typeof onSessionEnd !== 'function') continue;
    try {
      if (await outlasts(() => onSessionEnd.call(instance, sessionId), timeoutMs)) {
        logger.warn(`Provider "${tokenName(token)}" onSessionEnd() did not finish within ${timeoutMs} ms`);
      }
    } catch (error) {
      logger.warn(`Provider "${tokenName(token)}" failed in onSessionEnd(): ${messageOf(error)}`);
    }
  }
}

/** Run `run`, and answer true when it is still going after `timeoutMs` (it is not stopped). */
export async function outlasts(run: () => unknown, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs);
  });
  try {
    const finished = Promise.resolve()
      .then(run)
      .then(() => false);
    return await Promise.race([finished, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The message of a thrown value. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
