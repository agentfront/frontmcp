import type {
  PreReviewInput,
  ReviewDecision,
  ReviewFinding,
  ReviewOptions,
  ReviewRecord,
} from '@enclave-vm/core/worker';

import { isKeptValueCall } from '../kept-values/kept-value-script';
import { parallelFailuresOf } from '../utils/parallel-failure';
import type { JournaledCall } from './create-run-review';
import { whatRan, type EffectsOfRun } from './effects-of-run';
import type { CodeCallApprovalReference, ReviewApprovals } from './review-approvals';
import {
  MAX_TEXT_CHARS,
  NO_APPROVAL_CHANNEL,
  shownNameOf,
  type ApprovalCall,
  type ReviewRules,
  type RulesVerdict,
} from './review-rules';
import type { ReviewedScript, ScriptTools } from './script-tools';

/** A `pre` hook of Enclave's review: CodeCall's own, or a reviewer the server configured. */
export type CodeCallPreReviewer = (input: PreReviewInput) => Promise<ReviewDecision>;

/** The statuses a review gives `codecall.execute`. */
export type CodeCallReviewStatus = 'needs_changes' | 'needs_approval' | 'denied' | 'review_failed';

/** How the review ended a run. */
export interface CodeCallReviewOutcome {
  status: CodeCallReviewStatus;
  reason?: string;
  findings?: ReviewFinding[];
  /** Where a failed review failed: before the script (`script`), or at a call, after the calls before it ran. */
  phase?: ReviewRecord['phase'];
  /** The tool of the call a failed review failed at. */
  toolName?: string;
  /** The place in the run of the call it stopped at. */
  callIndex?: number;
}

export interface RunReviewOptions {
  rules?: ReviewRules;
  /** The server's reviewers, asked after the rules allow a script; loaded when first asked. */
  reviewers: () => Promise<readonly CodeCallPreReviewer[]>;
  /** The tools the names in a script reach now, for a script the server's reviewers read. */
  scriptTools?: (script: ReviewedScript) => ScriptTools;
  /** The full name of the tool the call at `callIndex` runs; undefined for a call that reaches none. */
  toolOfCall?: (toolName: string, callIndex: number) => string | undefined;
  /** Asked before the rules judge a script or a call: whether the call reaches its tool now, with its arguments. */
  reaches?: (input: PreReviewInput) => Promise<boolean>;
  approvals: ReviewApprovals;
  /** How long one review hook may take, in ms; Enclave's default when unset. */
  timeoutMs?: number;
  /** Whether a person can approve: the Approval plugin is installed, or the client can answer an elicitation. */
  hasApprovalChannel: boolean;
  /** The tools that are not read-only and that this run already called. */
  effects?: EffectsOfRun;
  /** Whether the run can pause at the call asked about now: an approval then resumes it from that call. */
  canPause?: () => boolean;
  /** Called when the call at `callIndex` used an approval. */
  onApprovedCall?: (callIndex: number) => void;
  /** Whether the run replays a record: its script's approvals are then left to each live call, as it is made. */
  replaysRecord?: boolean;
  /**
   * `codecall.invoke`: its one call runs right after the review of its script, which spends the call's approval once
   * nobody needs to be asked about anything else.
   */
  spendsAtScriptReview?: boolean;
}

const ALLOW: ReviewDecision = { decision: 'allow' };
/** Enclave's own limit on one review hook when `review.timeoutMs` is unset. */
const DEFAULT_REVIEW_TIMEOUT_MS = 30_000;
const REVIEW_ERROR_NAME = 'ReviewError';
/** The finding for a call that needs approval after tools with effects ran, in a run that cannot pause. */
export const APPROVAL_AFTER_EFFECTS_RULE = 'approval-after-effects';

function isCallRefusal(record: ReviewRecord): boolean {
  return record.phase === 'call' && (record.decision === 'denied' || record.decision === 'needs_changes');
}

/** The message Enclave throws into the script for a refused call (its `refusalMessage`), to tell which one it ended with. */
function refusalMessageOf(record: ReviewRecord): string {
  const subject = `the call to ${record.toolName ?? ''}`;
  if (record.decision === 'needs_changes') {
    const findings = (record.findings ?? [])
      .map((finding) => (finding.suggestion ? `${finding.message} (${finding.suggestion})` : finding.message))
      .join('; ');
    return `Review asks for changes to ${subject}: ${findings}`;
  }
  return `Review denied ${subject}: ${record.reason ?? ''}`;
}

/** The call refusals whose message no other refusal of the run shares, so an error's message tells them apart. */
function distinctRefusalsOf(decisions: readonly ReviewRecord[]): ReviewRecord[] {
  const refusals = decisions.filter(isCallRefusal);
  const messages = refusals.map(refusalMessageOf);
  return refusals.filter((_, index) => messages.indexOf(messages[index]) === messages.lastIndexOf(messages[index]));
}

/**
 * The call refusals a run ended with, uncaught, in call order: those whose message is the ReviewError's it threw, or
 * those a failed `parallel()` it threw listed. A refusal whose message the error does not carry whole is not one, nor
 * one whose message another refusal shares: the error does not tell which of them the run ended with.
 */
export function refusalsEndedWith(
  decisions: readonly ReviewRecord[],
  runError?: { name?: string; message?: string },
): ReviewRecord[] {
  const refusals = distinctRefusalsOf(decisions);
  const listed = parallelFailuresOf(runError?.message);
  const ended =
    runError?.name === REVIEW_ERROR_NAME
      ? refusals.filter((record) => refusalMessageOf(record) === runError.message)
      : refusals.filter((record) => listed?.(refusalMessageOf(record)) === true);
  return ended.sort((left, right) => (left.callIndex ?? 0) - (right.callIndex ?? 0));
}

/**
 * The call refusal a run ended with, uncaught: the first it threw or a failed `parallel()` listed, else, for a
 * ReviewError whose message names none of them, the last refusal, without its call when several share the message.
 */
function uncaughtRefusalOf(
  decisions: readonly ReviewRecord[],
  runError?: { name?: string; message?: string },
): ReviewRecord | undefined {
  const [first] = refusalsEndedWith(decisions, runError);
  if (first || runError?.name !== REVIEW_ERROR_NAME) return first;
  const refusals = decisions.filter(isCallRefusal);
  const last = refusals.at(-1);
  const shared = refusals.filter((record) => refusalMessageOf(record) === runError.message).length > 1;
  return last && shared ? { ...last, callIndex: undefined } : last;
}

/**
 * How the review ended a run, from Enclave's record of its decisions: a failed review, a refused script, a call that
 * needs approval (which stops the run), or a refused call the script did not catch, alone or in a `parallel()`.
 * Undefined when the review let the run end on its own.
 */
export function reviewOutcomeOf(
  decisions: readonly ReviewRecord[],
  runError?: { name?: string; message?: string },
): CodeCallReviewOutcome | undefined {
  const failed = decisions.find((record) => record.decision === 'review_failed');
  if (failed) {
    const { reason, phase, toolName } = failed;
    return { status: 'review_failed', reason, phase, ...(toolName !== undefined && { toolName }) };
  }
  const stopping = decisions.find(
    (record) => record.decision === 'needs_approval' || (record.phase === 'script' && record.decision !== 'allow'),
  );
  const refusal = stopping ?? uncaughtRefusalOf(decisions, runError);
  if (!refusal) return undefined;
  return {
    status: refusal.decision as CodeCallReviewStatus,
    ...(refusal.reason !== undefined && { reason: refusal.reason }),
    ...(refusal.findings && { findings: refusal.findings }),
    ...(refusal.callIndex !== undefined && { callIndex: refusal.callIndex }),
  };
}

/** The approval a `needs_approval` refers to, with the call it covers when a rule asked for it. */
export interface PendingApproval {
  reference: CodeCallApprovalReference;
  call?: ApprovalCall;
  /** For a whole script: the names in it that are not the name of the tool they reach, with that name. */
  otherNames?: ScriptTools['otherNames'];
}

/** The review of one run: the built-in rules, then the server's reviewers, with the approvals people granted. */
export class RunReview {
  /** The approval the last `needs_approval` of this run refers to, with the call it covers. */
  pendingApproval?: PendingApproval;
  /** The approval each call that needs one waits for, by its place in the run: a `parallel()` may ask for several. */
  private readonly pendingByCallIndex = new Map<number | undefined, PendingApproval>();
  /** The tools the script's names reached when the server's reviewers read it. */
  private reviewedTools?: ScriptTools;
  /** The calls that reached no tool when the rules judged them, by their place in the run. */
  private readonly unreached = new Set<number | undefined>();

  constructor(private readonly options: RunReviewOptions) {}

  /** How long one review hook may take, in ms. */
  get timeoutMs(): number {
    return this.options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;
  }

  /** Whether the run goes on from an earlier one, whose calls ran. */
  get resumes(): boolean {
    return this.options.replaysRecord === true;
  }

  /** The approvals this run's calls wait for. */
  get pendingApprovals(): Iterable<PendingApproval> {
    return this.pendingByCallIndex.values();
  }

  /** The approval the call at `callIndex` waits for (the script's, without one), else the last one asked for. */
  pendingApprovalAt(callIndex: number | undefined): PendingApproval | undefined {
    return this.pendingByCallIndex.get(callIndex) ?? this.pendingApproval;
  }

  /**
   * Whether the call at `callIndex` (`codecall.invoke`'s, without one) reached no tool when the rules judged it, so none
   * of them read the tool: the call does not run, also when it would reach the tool by now.
   */
  reachedNoTool(callIndex?: number): boolean {
    return this.unreached.has(callIndex);
  }

  /** Enclave's `review` option for the run. */
  get hooks(): ReviewOptions {
    const { timeoutMs } = this.options;
    return { pre: this.pre, ...(timeoutMs !== undefined && { timeoutMs }) };
  }

  readonly pre = async (input: PreReviewInput): Promise<ReviewDecision> => {
    if (input.phase === 'script') this.reviewedTools = this.options.scriptTools?.(input);
    if (this.options.rules && (await this.options.reaches?.(input)) === false) {
      this.unreached.add(input.phase === 'call' ? input.callIndex : undefined);
    }
    const verdict = this.rulesVerdictOf(input);
    if (verdict?.refusal) return verdict.refusal;
    if (input.phase === 'call' && this.runsAnotherTool(input.toolName, input.callIndex)) {
      return notTheReviewedTool(input.toolName, this.options.canPause?.() === true);
    }
    const asksApprovals = input.phase === 'call' || !this.options.replaysRecord;
    const approvalCalls = asksApprovals ? (verdict?.approvalCalls ?? []) : [];
    const callIndex = input.phase === 'call' ? input.callIndex : undefined;
    const needsApproval = await this.approvalOfCalls(approvalCalls, input.phase === 'call', callIndex);
    if (needsApproval) return needsApproval;
    if (input.phase === 'call') return ALLOW;
    for (const reviewer of await this.options.reviewers()) {
      const decision = await reviewer(input);
      if (decision.decision === 'allow') continue;
      if (decision.decision !== 'needs_approval') return decision;
      const { names, otherNames } = this.reviewedTools ?? {};
      const reference = this.options.approvals.scriptReferenceFor(names);
      const scriptNeedsApproval = await this.approvalOf({ reference, otherNames }, false, decision);
      if (scriptNeedsApproval) return scriptNeedsApproval;
    }
    if (!this.options.spendsAtScriptReview) return ALLOW;
    return (await this.approvalOfCalls(approvalCalls, true)) ?? ALLOW;
  };

  /** The answer for the first of `calls` that still needs a person, or undefined; with `consume`, approvals are spent. */
  private async approvalOfCalls(
    calls: readonly ApprovalCall[],
    consume: boolean,
    callIndex?: number,
  ): Promise<ReviewDecision | undefined> {
    for (const call of calls) {
      const needsApproval = await this.approvalOfCall(call, consume, callIndex);
      if (needsApproval) return needsApproval;
    }
    return undefined;
  }

  /** Whether the call runs another tool than the one its name reached when the server's reviewers read the script. */
  private runsAnotherTool(toolName: string, callIndex: number): boolean {
    if (!this.reviewedTools || isKeptValueCall(toolName)) return false;
    const tool = this.options.toolOfCall?.(toolName, callIndex);
    return tool !== undefined && tool !== this.reviewedTools.reached(toolName);
  }

  private rulesVerdictOf(input: PreReviewInput): RulesVerdict | undefined {
    const { rules } = this.options;
    if (!rules) return undefined;
    if (input.phase === 'script') return rules.reviewScript(input.analysis);
    return rules.reviewCall(input.toolName, input.args, input.callIndex);
  }

  private approvalOfCall(
    call: ApprovalCall,
    consume: boolean,
    callIndex: number | undefined,
  ): Promise<ReviewDecision | undefined> {
    const reference = this.options.approvals.referenceFor(call);
    return this.approvalOf(
      { reference, call },
      consume,
      {
        decision: 'needs_approval',
        reason: `Tool "${call.toolName}" is destructive: it runs once a person approves this call`,
      },
      callIndex,
    );
  }

  /** Undefined when a person approved the reference; otherwise the decision that stops the run. */
  private async approvalOf(
    pending: PendingApproval,
    consume: boolean,
    request: Extract<ReviewDecision, { decision: 'needs_approval' }>,
    callIndex?: number,
  ): Promise<ReviewDecision | undefined> {
    const state = await this.options.approvals.stateOf(pending.reference, consume, callIndex);
    // A reviewer's reason can fill what an answer takes: it is cut, and what is added to it is not
    const denied = (why: string): ReviewDecision => ({
      ...request,
      decision: 'denied',
      reason: `${request.reason.slice(0, MAX_TEXT_CHARS - why.length - 2)}; ${why}`,
    });
    if (state === 'approved') {
      if (consume && callIndex !== undefined) this.options.onApprovedCall?.(callIndex);
      return undefined;
    }
    if (state === 'denied') return denied('a person refused the approval');
    if (!this.options.hasApprovalChannel) return denied(NO_APPROVAL_CHANNEL);
    const { effects, canPause } = this.options;
    if (consume && pending.call && effects?.any() && !canPause?.())
      return needsOwnScript(pending.call.toolName, effects);
    this.pendingApproval = pending;
    this.pendingByCallIndex.set(callIndex, pending);
    return request;
  }
}

/**
 * The answer for a call whose name reaches another tool than when the server's reviewers read the script: a run that
 * can pause there is resumed, since its script sent again would make the calls before it again.
 */
function notTheReviewedTool(toolName: string, pausable: boolean): ReviewDecision {
  const ifPaused = pausable ? '; if the result has "paused", codecall.resume the run instead' : '';
  return {
    decision: 'denied',
    reason: `The tools changed since this script was reviewed: "${toolName}" is another tool now. Send the script again to have it reviewed with that tool${ifPaused}`,
  };
}

/**
 * The answer for a call that needs approval after tools with effects were called, in a run that cannot pause: approving
 * it would run the whole script, and those tools, again. The call that is `starting` is none of them.
 */
export function needsOwnScript(toolName: string, effects: EffectsOfRun, starting?: JournaledCall): ReviewDecision {
  return { decision: 'needs_changes', findings: approvalAfterEffectsFindings(toolName, effects, starting) };
}

/** The finding {@link needsOwnScript} answers with, also for a run that stopped for an approval and could not pause. */
export function approvalAfterEffectsFindings(
  toolName: string,
  effects: EffectsOfRun,
  starting?: JournaledCall,
): ReviewFinding[] {
  const shownName = shownNameOf(toolName);
  const message = effects.say((soFar) => {
    const did = whatRan(soFar);
    if (!did) return `Tool "${shownName}" needs a person's approval, which this run could not wait for`;
    return `Tool "${shownName}" needs a person's approval, but ${did} in this script; once approved, the whole script, those calls included, would run again`;
  }, starting);
  const suggestion = effects.say((soFar, unfinished) => {
    const did = whatRan(soFar);
    return `${did ? `${did}; send` : 'Send'} only ${shownName} and the other calls that did not run, in a new script${unfinished}`;
  }, starting);
  return [{ rule: APPROVAL_AFTER_EFFECTS_RULE, message, suggestion, toolName: shownName }];
}
