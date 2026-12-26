import type { ReviewFinding } from '@enclave-vm/core/worker';

import type {
  CodeCallDeniedResult,
  CodeCallExecuteResult,
  CodeCallNeedsApprovalResult,
  CodeCallNeedsChangesResult,
  CodeCallReviewFailedResult,
} from '../tools/execute.schema';
import {
  APPROVAL_AFTER_EFFECTS_RULE,
  approvalAfterEffectsFindings,
  type CodeCallReviewOutcome,
  type PendingApproval,
} from './run-review';

/** A `codecall:execute` result the review gave. */
export type CodeCallReviewResult =
  | CodeCallNeedsChangesResult
  | CodeCallNeedsApprovalResult
  | CodeCallDeniedResult
  | CodeCallReviewFailedResult;

const REVIEW_STATUSES: ReadonlySet<string> = new Set(['needs_changes', 'needs_approval', 'denied', 'review_failed']);

/** What a run goes on from: a paused run that `codecall:resume` resumes, or its own part before an approval. */
export type RunGoesOnFrom = 'pause' | 'approval';

const HOW_TO_GO_ON: Record<RunGoesOnFrom, string> = {
  pause:
    'If the result has "paused", codecall:resume the run again, or codecall:cancel it before you send the calls that ' +
    'did not run in a new script.',
  approval: 'Send only the calls that did not run, in a new script.',
};

/**
 * What a failed review leaves behind: nothing before the script ran, the calls before it after a call. A run that goes
 * on from an earlier part leaves the calls that part made.
 */
function whatRanBefore(outcome: CodeCallReviewOutcome, goesOnFrom: RunGoesOnFrom | undefined): string {
  if (outcome.phase === 'call') return 'The calls before it ran, and their effects are not rolled back.';
  if (!goesOnFrom) return 'Nothing ran, so the same script can be sent again.';
  return (
    'No call ran now, and the effects of the calls the run made before are not rolled back. ' + HOW_TO_GO_ON[goesOnFrom]
  );
}

/** The result for how the review ended a run, which may go on from an earlier part of it. */
export function reviewResultOf(
  outcome: CodeCallReviewOutcome,
  pending?: PendingApproval,
  goesOnFrom?: RunGoesOnFrom,
): CodeCallReviewResult {
  const findings = outcome.findings ?? [];
  const reason = outcome.reason ?? '';
  switch (outcome.status) {
    case 'review_failed':
      return {
        status: 'review_failed',
        error: { message: `Review failed: ${reason}. ${whatRanBefore(outcome, goesOnFrom)}` },
      };
    case 'needs_changes':
      return { status: 'needs_changes', findings };
    case 'needs_approval':
      return {
        status: 'needs_approval',
        reason,
        ...(pending && { approval: pending.reference }),
        ...(findings.length > 0 && { findings }),
      };
    case 'denied':
      return { status: 'denied', reason, ...(findings.length > 0 && { findings }) };
  }
}

/**
 * The result of a run that was not kept paused: a `needs_approval` of a call, after the run's calls with `effects`
 * (all it made, also after that call, in a `parallel()`), asks for the call in a script of its own, since approving it
 * would run those calls again.
 */
export function unpausedResultOf(
  result: CodeCallExecuteResult,
  pending: PendingApproval | undefined,
  effects: readonly string[],
): CodeCallExecuteResult {
  if (result.status !== 'needs_approval' || !pending?.call || effects.length === 0) return result;
  return {
    status: 'needs_changes',
    findings: approvalAfterEffectsFindings(pending.call.toolName, effects),
  };
}

/**
 * The `findings` of a run that is over, without what they say to send: the run's note says that. An
 * `approval-after-effects` says nothing else.
 */
function withoutAdvice(findings: readonly ReviewFinding[] = []): ReviewFinding[] {
  return findings
    .filter(({ rule }) => rule !== APPROVAL_AFTER_EFFECTS_RULE)
    .map(({ suggestion: _advice, ...finding }) => finding);
}

const CALLS_STILL_RUNNING = / \(\d+ tool calls? (?:was|were) still running; .*\)$/;

/** What a `timeout` says after its reason of the `count` calls that had not ended: nothing rolls their effects back. */
export function callsStillRunning(count: number): string {
  if (count === 0) return '';
  return (
    ` (${count} tool call${count === 1 ? ' was' : 's were'} still running; ` +
    'the script did not receive the result, and the effects are not rolled back)'
  );
}

/**
 * `result` of a run that is over, with `note` where the agent reads why; an `ok` result says it in its log. A
 * `needs_approval` becomes `needs_changes`: nothing goes on once that approval is given. The note alone says which
 * calls to send, and which were still in their tools, so a `timeout` does not count them: it counts those too that had
 * not reached their tools, which do not run any more.
 */
export function withNote(result: CodeCallExecuteResult, note: string | undefined): CodeCallExecuteResult {
  if (note === undefined) return result;
  const noted = (why: string) => `${why.replace(/\.$/, '')}. ${note}`;
  switch (result.status) {
    case 'ok':
      return { ...result, logs: [...(result.logs ?? []), note] };
    case 'denied':
      return {
        ...result,
        reason: noted(result.reason),
        ...(result.findings && { findings: withoutAdvice(result.findings) }),
      };
    case 'needs_approval':
    case 'needs_changes': {
      const message = result.status === 'needs_approval' ? noted(result.reason) : note;
      const findings = [...withoutAdvice(result.findings), { rule: 'corrected-arguments', message }];
      return { status: 'needs_changes', findings };
    }
    case 'timeout':
      return { ...result, error: { message: noted(result.error.message.replace(CALLS_STILL_RUNNING, '')) } };
    default:
      return { ...result, error: { ...result.error, message: noted(result.error.message) } } as typeof result;
  }
}

/** The run record's `reviewDecision` for a reviewed run: its review status, or `allow`. */
export function reviewDecisionOf(result: CodeCallExecuteResult): string {
  return REVIEW_STATUSES.has(result.status) ? result.status : 'allow';
}
