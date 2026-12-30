import type {
  PreReviewInput,
  ReviewDecision,
  ReviewFinding,
  ReviewOptions,
  ReviewRecord,
} from '@enclave-vm/core/worker';

import { PublicMcpError } from '@frontmcp/sdk';

import { parallelFailuresOf } from '../utils/parallel-failure';
import type { JournaledCall } from './create-run-review';
import { namesInShort, whatRan, type EffectsOfRun } from './effects-of-run';
import type { CodeCallApprovalReference, ReviewApprovals } from './review-approvals';
import {
  NO_APPROVAL_CHANNEL,
  shownNameOf,
  type ApprovalCall,
  type ReviewedTool,
  type ReviewRules,
  type RulesVerdict,
} from './review-rules';

/** A `pre` hook of Enclave's review: CodeCall's own, or a reviewer the server configured. */
export type CodeCallPreReviewer = (input: PreReviewInput) => Promise<ReviewDecision>;

/** The statuses a review gives `codecall:execute`. */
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
  /**
   * A call of the script, or the one of a `codecall:invoke`, judged with its arguments, when it is of a destructive tool
   * or reaches none.
   */
  destructiveCallOf?: (input: PreReviewInput) => Promise<DestructiveCall | undefined>;
  approvals: ReviewApprovals;
  /** How long one review hook may take, in ms; Enclave's default when unset. */
  timeoutMs?: number;
  /** Whether a person can approve: the Approval plugin is installed, or the client can answer an elicitation. */
  hasApprovalChannel: boolean;
  /** Whether the rules ask a person to approve a destructive call. */
  asksForDestructive?: boolean;
  /** Why nobody can approve without an approval channel, where that is not what the server and the client support. */
  noApprovalReason?: string;
  /** The tools that are not read-only and that this run already called. */
  effects?: EffectsOfRun;
  /** Whether the run can pause at the call asked about now: an approval then resumes it from that call. */
  canPause?: () => boolean;
  /** Called when the call at `callIndex` used an approval. */
  onApprovedCall?: (callIndex: number) => void;
  /** Whether the run replays a record: its script's approvals are then left to each live call, as it is made. */
  replaysRecord?: boolean;
  /** `codecall:invoke`: its one call runs right after the review of its script, which spends the call's approval. */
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

/** A call of a destructive tool, or of a name that reaches no tool, and whether the caller may make it as it is. */
export interface DestructiveCall {
  call: ApprovalCall;
  allowed: boolean;
}

/** Refuses a call whose tool became destructive after the review of the call, which asked nobody to approve it. */
export function becameDestructiveError(toolName: string): PublicMcpError {
  return new PublicMcpError(
    `Tool "${shownNameOf(toolName)}" became destructive after this call was reviewed, so the call did not run: send it again`,
    'TOOL_CHANGED',
  );
}

/** The approval a `needs_approval` refers to, with the call it covers when a rule asked for it. */
export interface PendingApproval {
  reference: CodeCallApprovalReference;
  call?: ApprovalCall;
}

/** The review of one run: the built-in rules, then the server's reviewers, with the approvals people granted. */
export class RunReview {
  /** The approval the last `needs_approval` of this run refers to, with the call it covers. */
  pendingApproval?: PendingApproval;
  /** The approval each call that needs one waits for, by its place in the run: a `parallel()` may ask for several. */
  private readonly pendingByCallIndex = new Map<number | undefined, PendingApproval>();
  /** The calls the caller could not make when they were reviewed, by their place in the run. */
  private readonly notAllowed = new Set<number | undefined>();
  /** The calls whose approval was spent, by their place in the run. */
  private readonly approvedCalls = new Set<number | undefined>();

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
   * Whether the caller could not make the call at `callIndex` (`codecall:invoke`'s, without one) when it was reviewed: it
   * reached no tool, or a destructive one the caller's authorities refuse it with. Such a call does not run.
   */
  refusedAtReview(callIndex?: number): boolean {
    return this.notAllowed.has(callIndex);
  }

  /**
   * Whether the tool the call at `callIndex` reaches now is destructive, though its review saw one that was not and asked
   * nobody: a tool was registered, removed or loaded meanwhile. Such a call does not run.
   */
  becameDestructive(tool: Pick<ReviewedTool, 'annotations'>, callIndex?: number): boolean {
    const isDestructive = tool.annotations?.destructiveHint === true;
    return this.options.asksForDestructive === true && isDestructive && !this.approvedCalls.has(callIndex);
  }

  /** Enclave's `review` option for the run. */
  get hooks(): ReviewOptions {
    const { timeoutMs } = this.options;
    return { pre: this.pre, ...(timeoutMs !== undefined && { timeoutMs }) };
  }

  readonly pre = async (input: PreReviewInput): Promise<ReviewDecision> => {
    const verdict = await this.rulesVerdictOf(input);
    if (verdict?.refusal) return verdict.refusal;
    const asksApprovals = input.phase === 'call' || !this.options.replaysRecord;
    const callIndex = input.phase === 'call' ? input.callIndex : undefined;
    const spends = input.phase === 'call' || this.options.spendsAtScriptReview === true;
    for (const call of asksApprovals ? (verdict?.approvalCalls ?? []) : []) {
      const needsApproval = await this.approvalOfCall(call, spends, callIndex);
      if (needsApproval) return needsApproval;
    }
    if (input.phase === 'call') return ALLOW;
    for (const reviewer of await this.options.reviewers()) {
      const decision = await reviewer(input);
      if (decision.decision === 'allow') continue;
      if (decision.decision !== 'needs_approval') return decision;
      const needsApproval = await this.approvalOf(
        { reference: this.options.approvals.referenceFor() },
        false,
        decision,
      );
      if (needsApproval) return needsApproval;
    }
    return ALLOW;
  };

  private async rulesVerdictOf(input: PreReviewInput): Promise<RulesVerdict | undefined> {
    const { rules, destructiveCallOf } = this.options;
    if (!rules) return undefined;
    const verdict =
      input.phase === 'script' ? rules.reviewScript(input.analysis) : rules.reviewCall(input.toolName, input.args);
    if (!destructiveCallOf || verdict.refusal || verdict.approvalCalls.length > 0) return verdict;
    const destructive = await destructiveCallOf(input);
    if (destructive?.allowed) return rules.reviewDestructiveCall(destructive.call);
    if (destructive) this.notAllowed.add(input.phase === 'call' ? input.callIndex : undefined);
    return verdict;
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
    const state = await this.options.approvals.stateOf(pending.reference, consume);
    if (state === 'approved') {
      if (consume) this.approvedCalls.add(callIndex);
      if (consume && callIndex !== undefined) this.options.onApprovedCall?.(callIndex);
      return undefined;
    }
    if (state === 'denied') {
      return { ...request, decision: 'denied', reason: `${request.reason}; a person refused the approval` };
    }
    if (!this.options.hasApprovalChannel) {
      return {
        ...request,
        decision: 'denied',
        reason: `${request.reason}; ${this.options.noApprovalReason ?? NO_APPROVAL_CHANNEL}`,
      };
    }
    const { effects, canPause } = this.options;
    if (consume && pending.call && effects?.any() && !canPause?.())
      return needsOwnScript(pending.call.toolName, effects);
    this.pendingApproval = pending;
    this.pendingByCallIndex.set(callIndex, pending);
    return request;
  }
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
  const message = effects.say((soFar) => {
    const did = whatRan(soFar);
    if (!did) return `Tool "${toolName}" needs a person's approval, which this run could not wait for`;
    const repeated = namesInShort([...soFar.ran, ...soFar.started]);
    return `Tool "${toolName}" needs a person's approval, but ${did} in this script; once approved, the whole script, ${repeated} included, would run again`;
  }, starting);
  const suggestion = effects.say((soFar, unfinished) => {
    const did = whatRan(soFar);
    return `${did ? `${did}; send` : 'Send'} only ${toolName} and the other calls that did not run, in a new script${unfinished}`;
  }, starting);
  return [{ rule: APPROVAL_AFTER_EFFECTS_RULE, message, suggestion, toolName }];
}
