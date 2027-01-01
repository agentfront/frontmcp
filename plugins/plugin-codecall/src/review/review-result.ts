import type { ReviewFinding } from '@enclave-vm/core/worker';

import type { CodeCallPausedAnswer } from '../runs/run-pause';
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

/** A `codecall.execute` result the review gave. */
export type CodeCallReviewResult =
  CodeCallNeedsChangesResult | CodeCallNeedsApprovalResult | CodeCallDeniedResult | CodeCallReviewFailedResult;

const REVIEW_STATUSES: ReadonlySet<string> = new Set(['needs_changes', 'needs_approval', 'denied', 'review_failed']);

const CALLS_BEFORE_RAN = 'The calls before it ran, and their effects are not rolled back.';
/** The same where not each of them ran, or ended, by then. */
const SOME_BEFORE_RAN = 'The effects of the calls that ran before it are not rolled back.';

/**
 * What a failed review leaves behind: nothing before the script ran, the calls before it after a call. In a run that
 * goes on from an earlier one, `resumed`, the calls that one made too.
 */
function whatRanBefore(outcome: CodeCallReviewOutcome, resumed: boolean): string {
  if (outcome.phase === 'call') return CALLS_BEFORE_RAN;
  if (!resumed) return 'Nothing ran, so the same script can be sent again.';
  return (
    'No call ran now, and the effects of the calls the run made before are not rolled back; if the result has ' +
    '"paused", codecall.resume the run again instead of sending the script'
  );
}

/** The result for how the review ended a run: one that goes on from an earlier one, when it was `resumed`. */
export function reviewResultOf(
  outcome: CodeCallReviewOutcome,
  pending?: PendingApproval,
  resumed = false,
): CodeCallReviewResult {
  const findings = outcome.findings ?? [];
  const reason = outcome.reason ?? '';
  const atCall = outcome.toolName === undefined ? '' : ` at the call to ${shownNameOf(outcome.toolName)}`;
  switch (outcome.status) {
    case 'review_failed':
      return {
        status: 'review_failed',
        error: { message: `Review failed${atCall}: ${reason}. ${whatRanBefore(outcome, resumed)}` },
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
 * calls to send, and which were still in their tools, so a `timeout` does not count them.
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

/** How the agent goes on with a run paused before `call`, which its result says where it says why the run stopped. */
function resumeStepOf(
  status: CodeCallExecuteResult['status'],
  runId: string,
  call: CodeCallPausedAnswer['call'],
): string {
  const { position, tool } = call;
  const resume = `codecall.resume with "runId": "${runId}"`;
  const how =
    status === 'needs_approval'
      ? `After the approval, call ${resume}`
      : `To make it with other arguments, call ${resume}, "position": ${position} and "arguments"; to make it as it was, once what stopped it is fixed, send the "runId" alone`;
  return (
    `The run is paused before call ${position}, "${shownNameOf(tool)}", which did not run. ${how}. ` +
    'Do not send the script again: that would repeat the calls that ran'
  );
}

/** The step after a run that stopped: resumes it when it is paused, or sends its script again when that repeats no effect. */
function nextStepOf(
  status: CodeCallExecuteResult['status'],
  { runId, paused, madeNoCall }: StoppedRun,
): string | undefined {
  if (runId !== undefined && paused) return resumeStepOf(status, runId, paused.call);
  if (status === 'needs_approval') return 'After the approval, send the same script again';
  if (status === 'needs_changes' && madeNoCall) return 'Nothing ran: fix each finding and send the whole script again';
  return undefined;
}

/** What {@link withNextStep} reads of a run: its id, its pause, and whether it made no call. */
interface StoppedRun {
  runId?: string;
  paused?: CodeCallPausedAnswer;
  madeNoCall?: boolean;
}

/** `result` with what the agent does next, where it reads why the run stopped. A `review_failed` already says so. */
export function withNextStep(result: CodeCallExecuteResult, run: StoppedRun): CodeCallExecuteResult {
  const step = nextStepOf(result.status, run);
  if (step === undefined) return result;
  const told = (why: string) => `${why.replace(/\.$/, '')}. ${step}`;
  switch (result.status) {
    case 'ok':
    case 'review_failed':
      return result;
    case 'needs_approval':
    case 'denied':
      return { ...result, reason: told(result.reason) };
    case 'needs_changes': {
      const [first, ...others] = result.findings;
      return first ? { ...result, findings: [{ ...first, message: told(first.message) }, ...others] } : result;
    }
    default:
      return { ...result, error: { ...result.error, message: told(result.error.message) } } as typeof result;
  }
}

/** The run record's `reviewDecision` for a reviewed run: its review status, or `allow`. */
export function reviewDecisionOf(result: CodeCallExecuteResult): string {
  return REVIEW_STATUSES.has(result.status) ? result.status : 'allow';
}
