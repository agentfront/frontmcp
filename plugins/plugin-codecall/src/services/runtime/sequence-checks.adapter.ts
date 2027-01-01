// file: plugins/plugin-codecall/src/services/runtime/sequence-checks.adapter.ts
//
// Enclave's tool-call sequence checks before each call of a `sandboxAdapter`, which replaces the double VM's parent realm that applies them on Node.

import type { ExecutionContext, ExecutionResult, SandboxAdapter } from '@enclave-vm/core';

import { SANDBOX_DEFAULTS } from '../../sandbox-defaults';
import type { CodeCallRapidEnumerationPolicy } from './runtime.types';

/** How far back the rapid-enumeration check looks for calls to the same tool. */
export const RAPID_ENUMERATION_WINDOW_MS = 5_000;

/** The threshold when the policy sets none. */
export const DEFAULT_RAPID_ENUMERATION_THRESHOLD = SANDBOX_DEFAULTS.rapidEnumerationThreshold;

export const RAPID_ENUMERATION_MESSAGE =
  'Suspicious pattern detected: Rapid enumeration of resources [RAPID_ENUMERATION]';

/** A call the checks have passed, in the shape of Enclave's `OperationHistory`. */
export interface PastCall {
  operationName: string;
  timestamp: number;
}

/** One of Enclave's suspicious patterns: a refusal of the call when `detect` is true. */
export interface SequencePattern {
  id: string;
  description: string;
  detect(
    operationName: string,
    args: unknown,
    history: readonly PastCall[],
    policy: CodeCallRapidEnumerationPolicy,
  ): boolean;
}

const DATA_ACCESS = /list|query|get|fetch|read|search|find|select/i;

function thresholdFor(policy: CodeCallRapidEnumerationPolicy, toolName: string): number {
  const overrides = policy.overrides ?? {};
  return Object.hasOwn(overrides, toolName)
    ? (overrides[toolName] as number)
    : (policy.threshold ?? DEFAULT_RAPID_ENUMERATION_THRESHOLD);
}

/** Enclave's `DEFAULT_SUSPICIOUS_PATTERNS` in its order, which its browser and worker entries do not export; RAPID_ENUMERATION as its worker runner applies it. */
export const SEQUENCE_PATTERNS: readonly SequencePattern[] = [
  {
    id: 'EXFIL_LIST_SEND',
    description: 'List/query followed by send/export (potential exfiltration)',
    detect: (operationName, _args, history) => {
      const recentQueries = history.filter((h) => DATA_ACCESS.test(h.operationName) && Date.now() - h.timestamp < 5e3);
      const isSendOperation = /send|export|post|write|upload|publish|emit|transmit|forward/i.test(operationName);
      return recentQueries.length > 0 && isSendOperation;
    },
  },
  {
    id: 'RAPID_ENUMERATION',
    description: 'Rapid enumeration of resources',
    detect: (operationName, _args, history, policy) => {
      const now = Date.now();
      const recent = history.filter(
        (h) => h.operationName === operationName && now - h.timestamp < RAPID_ENUMERATION_WINDOW_MS,
      );
      return recent.length >= thresholdFor(policy, operationName);
    },
  },
  {
    id: 'CREDENTIAL_EXFIL',
    description: 'Credential access followed by external operation',
    detect: (operationName, _args, history) => {
      const recentCredentialAccess = history.filter(
        (h) =>
          /secret|credential|password|token|key|auth|api[_-]?key/i.test(h.operationName) &&
          Date.now() - h.timestamp < 1e4,
      );
      const isExternalOperation = /http|api|external|webhook|slack|email|sms|notification/i.test(operationName);
      return recentCredentialAccess.length > 0 && isExternalOperation;
    },
  },
  {
    id: 'BULK_OPERATION',
    description: 'Bulk/batch operation detected',
    detect: (operationName, args) => {
      const isBulkOperation = /\b(bulk|batch|mass|dump)\b|export[_-]all\b/i.test(operationName);
      if (typeof args === 'object' && args !== null) {
        try {
          const argStr = JSON.stringify(args).toLowerCase();
          const firstLimit = argStr.indexOf('limit');
          const hasBulkArgs =
            (firstLimit >= 0 && /[0-9]{4}/.test(argStr.slice(firstLimit + 5))) ||
            argStr.indexOf('"*"') >= 0 ||
            argStr.indexOf('nolimit') >= 0 ||
            argStr.indexOf('no_limit') >= 0 ||
            argStr.indexOf('no-limit') >= 0;
          if (hasBulkArgs) return true;
        } catch {
          // As in Enclave: arguments that cannot be serialized are judged by the name alone.
        }
      }
      return isBulkOperation;
    },
  },
  {
    id: 'DELETE_AFTER_ACCESS',
    description: 'Delete operation after data access (potential cover-up)',
    detect: (operationName, _args, history) => {
      const isDeleteOperation = /delete|remove|destroy|purge|clear|wipe|erase/i.test(operationName);
      if (!isDeleteOperation) return false;
      return history.some((h) => DATA_ACCESS.test(h.operationName) && Date.now() - h.timestamp < 3e4);
    },
  },
];

/** Enclave's refusal of a call by its name and arguments alone (BULK_OPERATION), as a resumed call's corrected arguments are judged. */
export function argumentsRefusalOf(toolName: string, args: unknown): string | undefined {
  const pattern = SEQUENCE_PATTERNS.find(({ id }) => id === 'BULK_OPERATION');
  if (!pattern?.detect(toolName, args, [], {})) return undefined;
  return `Suspicious pattern detected: ${pattern.description} [${pattern.id}]`;
}

/** One run's checks, as the context's `beforeToolCall`. Replayed calls skip them, and a refused call does not count. */
function sequenceCheck(
  policy: CodeCallRapidEnumerationPolicy,
  context: ExecutionContext,
): (toolName: string, args: unknown) => boolean {
  const replayed = context.replayedCalls ?? [];
  let resumeAtMs = context.replayedCallsResumeAtMs;
  const history: PastCall[] = [];
  let replaying = true;
  let latestRecordedMoment: { elapsedMs: number; reachedAt: number } | undefined;

  const placeReplayedCalls = (now: number): void => {
    if (history.length === replayed.length && resumeAtMs !== undefined) {
      latestRecordedMoment = { elapsedMs: resumeAtMs, reachedAt: now };
      resumeAtMs = undefined;
    }
    if (!latestRecordedMoment) return;
    const { elapsedMs, reachedAt } = latestRecordedMoment;
    history.forEach((call, index) => (call.timestamp = reachedAt + replayed[index].elapsedMs - elapsedMs));
  };

  return (toolName, args) => {
    const now = Date.now();
    if (replaying) {
      const listed = replayed[history.length];
      if (listed?.callIndex === history.length && listed.toolName === toolName) {
        latestRecordedMoment = { elapsedMs: listed.elapsedMs, reachedAt: now };
        history.push({ operationName: toolName, timestamp: now });
        return true;
      }
      placeReplayedCalls(now);
    }
    for (const pattern of SEQUENCE_PATTERNS) {
      if (!pattern.detect(toolName, args, history, policy)) continue;
      context.onRefusedCall?.({ code: 'SUSPICIOUS_SEQUENCE', toolName, pattern: pattern.id });
      throw new Error(`Suspicious pattern detected: ${pattern.description} [${pattern.id}]`);
    }
    replaying = false;
    history.push({ operationName: toolName, timestamp: now });
    return true;
  };
}

/** `adapter` with the sequence checks before every tool call. Disposing it disposes `adapter`. */
export function withSequenceChecks(adapter: SandboxAdapter, policy: CodeCallRapidEnumerationPolicy): SandboxAdapter {
  return {
    reportsStatements: adapter.reportsStatements,
    supportsHostClock: adapter.supportsHostClock,
    execute<T = unknown>(code: string, context: ExecutionContext): Promise<ExecutionResult<T>> {
      const beforeToolCall = sequenceCheck(policy, context);
      return adapter.execute<T>(code, Object.create(context, { beforeToolCall: { value: beforeToolCall } }));
    },
    dispose: () => adapter.dispose(),
  };
}
