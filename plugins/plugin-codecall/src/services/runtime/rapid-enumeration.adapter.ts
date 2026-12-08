// file: plugins/plugin-codecall/src/services/runtime/rapid-enumeration.adapter.ts
//
// The rapid-enumeration check for an Enclave that runs scripts through a `sandboxAdapter`. Enclave
// applies it in the double VM's parent realm, which a `sandboxAdapter` replaces, so the `node-vm`
// runtime applies it here in a browser build: the same window, threshold and overrides, the same
// refusal, and replayed calls exempt and kept at their recorded times, as Enclave's own policy does.

import type { ExecutionContext, ExecutionResult, SandboxAdapter } from '@enclave-vm/core';

import type { CodeCallRapidEnumerationPolicy } from './runtime.types';

/** How far back the check looks for calls to the same tool. */
export const RAPID_ENUMERATION_WINDOW_MS = 5_000;

/** Enclave's threshold when CodeCall sets none. */
export const DEFAULT_RAPID_ENUMERATION_THRESHOLD = 30;

export const RAPID_ENUMERATION_MESSAGE =
  'Suspicious pattern detected: Rapid enumeration of resources [RAPID_ENUMERATION]';

interface PastCall {
  toolName: string;
  at: number;
}

function thresholdFor(policy: CodeCallRapidEnumerationPolicy, toolName: string): number {
  const overrides = policy.overrides ?? {};
  return Object.hasOwn(overrides, toolName)
    ? (overrides[toolName] as number)
    : (policy.threshold ?? DEFAULT_RAPID_ENUMERATION_THRESHOLD);
}

/** One run's check, as the context's `beforeToolCall`. */
function rapidEnumerationCheck(
  policy: CodeCallRapidEnumerationPolicy,
  context: ExecutionContext,
): (toolName: string) => boolean {
  const replayed = context.replayedCalls ?? [];
  const resumeAtMs = context.replayedCallsResumeAtMs ?? replayed.at(-1)?.elapsedMs ?? 0;
  const calls: PastCall[] = [];
  let nextReplayed = 0;
  let passed = 0;
  let live = false;

  return (toolName) => {
    const listed = replayed[nextReplayed];
    const isReplayed = !live && listed?.callIndex === passed && listed.toolName === toolName;
    passed++;
    if (isReplayed) {
      nextReplayed++;
      calls.push({ toolName, at: listed.elapsedMs });
      return true;
    }
    const now = Date.now();
    if (!live) {
      live = true;
      for (const call of calls) call.at += now - resumeAtMs;
    }
    const recent = calls.filter((call) => call.toolName === toolName && now - call.at < RAPID_ENUMERATION_WINDOW_MS);
    if (recent.length >= thresholdFor(policy, toolName)) {
      context.onRefusedCall?.({ code: 'SUSPICIOUS_SEQUENCE', toolName, pattern: 'RAPID_ENUMERATION' });
      throw new Error(RAPID_ENUMERATION_MESSAGE);
    }
    calls.push({ toolName, at: now });
    return true;
  };
}

/** `adapter` with the rapid-enumeration check before every tool call. Disposing it disposes `adapter`. */
export function withRapidEnumerationCheck(
  adapter: SandboxAdapter,
  policy: CodeCallRapidEnumerationPolicy,
): SandboxAdapter {
  return {
    reportsStatements: adapter.reportsStatements,
    supportsHostClock: adapter.supportsHostClock,
    execute<T = unknown>(code: string, context: ExecutionContext): Promise<ExecutionResult<T>> {
      const beforeToolCall = rapidEnumerationCheck(policy, context);
      return adapter.execute<T>(code, Object.create(context, { beforeToolCall: { value: beforeToolCall } }));
    },
    dispose: () => adapter.dispose(),
  };
}
