import type { ReviewFinding } from '@enclave-vm/core/worker';

import type {
  CodeCallDeniedResult,
  CodeCallExecuteResult,
  CodeCallNeedsApprovalResult,
  CodeCallNeedsChangesResult,
  CodeCallReviewFailedResult,
} from '../tools/execute.schema';
import type { EffectsOfRun } from './effects-of-run';
import { shownNameOf } from './review-rules';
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

const CALLS_BEFORE_RAN = 'The calls before it ran, and their effects are not rolled back.';
/** The same where not each of them ran, or ended, by then. */
const SOME_BEFORE_RAN = 'The effects of the calls that ran before it are not rolled back.';

/**
 * What a failed review leaves behind: nothing before the script ran, the calls before it after a call. A run that goes
 * on from an earlier part leaves the calls that part made.
 */
function whatRanBefore(outcome: CodeCallReviewOutcome, goesOnFrom: RunGoesOnFrom | undefined): string {
  if (outcome.phase === 'call') return CALLS_BEFORE_RAN;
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
  const atCall = outcome.toolName === undefined ? '' : ` at the call to ${shownNameOf(outcome.toolName)}`;
  switch (outcome.status) {
    case 'review_failed':
      return {
        status: 'review_failed',
        error: { message: `Review failed${atCall}: ${reason}. ${whatRanBefore(outcome, goesOnFrom)}` },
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
 * The result of a run that was not kept paused: a `needs_approval` of a call, in a run that called tools with `effects`
 * (all it called, also after that call, in a `parallel()`), asks for the call in a script of its own, since approving it
 * would run those calls again.
 */
export function unpausedResultOf(
  result: CodeCallExecuteResult,
  pending: PendingApproval | undefined,
  effects: EffectsOfRun,
): CodeCallExecuteResult {
  if (result.status !== 'needs_approval' || !pending?.call || !effects.any()) return result;
  return {
    status: 'needs_changes',
    findings: approvalAfterEffectsFindings(pending.call.toolName, effects),
  };
}

/** Whether `result` has something the run's findings and refusals said of its calls. */
export function saysOfCalls(result: CodeCallExecuteResult, effects: EffectsOfRun): boolean {
  if ('error' in result) return effects.isSaidIn(result.error.message);
  const findings = ('findings' in result && result.findings) || [];
  return findings.some(({ message, suggestion = '' }) => effects.isSaidIn(message) || effects.isSaidIn(suggestion));
}

/** `result` with what it says of its run's calls as they stand now, and of the `unfinished` ones once the run is over. */
export function withCallsNow(
  result: CodeCallExecuteResult,
  effects: EffectsOfRun,
  unfinished = '',
): CodeCallExecuteResult {
  const now = (text: string) => effects.sayAgain(text, unfinished);
  if ('error' in result) {
    return { ...result, error: { ...result.error, message: now(result.error.message) } } as typeof result;
  }
  if (!('findings' in result) || !result.findings) return result;
  const findings = result.findings.map((finding) => ({
    ...finding,
    message: now(finding.message),
    ...(finding.suggestion !== undefined && { suggestion: now(finding.suggestion) }),
  }));
  return { ...result, findings } as typeof result;
}

/** `result` of a run that is over, with what is told of its `unfinished` calls where the agent reads why it ended. */
export function withUnfinishedCalls(result: CodeCallExecuteResult, unfinished: string): CodeCallExecuteResult {
  if (!unfinished) return result;
  const told = (why: string) => `${why.replace(CALLS_BEFORE_RAN, SOME_BEFORE_RAN).replace(/\.$/, '')}. ${unfinished}`;
  switch (result.status) {
    case 'ok':
      return result;
    case 'needs_approval':
    case 'denied':
      return { ...result, reason: told(result.reason) };
    case 'needs_changes':
      return { ...result, findings: [...result.findings, { rule: 'unfinished-calls', message: unfinished }] };
    default:
      return { ...result, error: { ...result.error, message: told(result.error.message) } } as typeof result;
  }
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

/** Whether the review or the budgets gave `result`. */
export function isReviewResult(result: CodeCallExecuteResult): boolean {
  return REVIEW_STATUSES.has(result.status);
}

/** The run record's `reviewDecision` for a reviewed run: its review status, or `allow`. */
export function reviewDecisionOf(result: CodeCallExecuteResult): string {
  return isReviewResult(result) ? result.status : 'allow';
}
