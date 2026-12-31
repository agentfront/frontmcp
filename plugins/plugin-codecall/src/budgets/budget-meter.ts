import type { ReviewDecision, ReviewOptions } from '@enclave-vm/core/worker';

import { principalScopeIdentity, PublicMcpError, type FrontMcpLogger } from '@frontmcp/sdk';

import type { CodeCallBudget } from '../codecall.types';
import type { ReviewCallerContext } from '../review/create-run-review';
import { EffectsOfRun, whatRan } from '../review/effects-of-run';
import type { CodeCallApprovalReference, ReviewApprovals } from '../review/review-approvals';
import { NO_APPROVAL_CHANNEL, shownNameOf } from '../review/review-rules';
import { needsOwnScript, type PendingApproval } from '../review/run-review';
import { isBlockedSelfReference } from '../security/self-reference-guard';
import { ExecutionEndedError } from '../services/runtime/execution-gate';
import type { CallReservation, CodeCallBudgetStore, ExceededBudget } from './budget-store';

export const BUDGET_EXCEEDED_RULE = 'budget-exceeded';
export const BUDGET_UNAVAILABLE_RULE = 'budget-unavailable';

/** The code of a call stopped as it entered its tool, which a script sees as `RATE_LIMITED`. */
const STOPPED_AT_DISPATCH_CODE = 'RATE_LIMIT_EXCEEDED';

const UNIT_BY_COUNT: Record<CodeCallBudget['counts'], string> = {
  toolCalls: 'tool calls',
  recordsChanged: 'records changed',
};

const SUGGESTION_BY_DECISION: Record<CodeCallBudget['onExceeded'], string> = {
  needs_approval: 'A person can approve this call; otherwise send it again once the window resets',
  denied:
    'Once the window resets, send this call and the others that did not run in a new script, not the calls that already ran',
};

/** What a suggestion adds where the run can pause at the call: resuming it stands in for a new script. */
const IF_PAUSED = '; if the result has "paused", codecall.resume the run then instead of sending a script';

const UNAVAILABLE_REASON =
  'The budgets could not be checked, so the call did not run; a window reset does not fix this';
const REFUSED_BY_PERSON = 'a person refused to approve it';

/** What budgets answer: they never ask for changes. */
export type BudgetDecision = Extract<ReviewDecision, { decision: 'allow' | 'needs_approval' | 'denied' }>;

const ALLOW: BudgetDecision = { decision: 'allow' };

/** A call as the budgets see it: its tool, its arguments and its place in the run. */
export interface BudgetCall {
  toolName: string;
  args: unknown;
  callIndex?: number;
}

/** The budgets' answer for a call, with the approval a `needs_approval` waits for. */
export interface BudgetVerdict {
  decision: ReviewDecision;
  pending?: PendingApproval;
}

/** What a refusal says: its reason, or its first finding's message, with that finding's suggestion. */
export function messageOf(decision: Exclude<ReviewDecision, { decision: 'allow' }>): string {
  const [finding] = decision.findings ?? [];
  const said = 'reason' in decision ? decision.reason : (finding?.message ?? '');
  return finding?.suggestion ? `${said} (${finding.suggestion})` : said;
}

/** The tool context budgets read their caller from: the review's, with the address of the request. */
type BudgetCallerContext = Omit<ReviewCallerContext, 'tryGetContext'> & {
  tryGetContext():
    (NonNullable<ReturnType<ReviewCallerContext['tryGetContext']>> & { metadata?: { clientIp?: string } }) | undefined;
};

/**
 * Who budgets count for: the signed-in user its auth context names, by issuer and tenant; else the session, or the
 * address of a caller without one.
 */
export function budgetCallerOf(context: BudgetCallerContext): string {
  const request = context.tryGetContext();
  const { auth } = context;
  const caller =
    auth.isAnonymous || !request?.authInfo ? undefined : principalScopeIdentity(request.authInfo, auth.user.sub);
  if (caller) return `caller:${caller}`;
  const session = request?.verifiedSessionId;
  if (session) return `session:${session}`;
  const clientIp = request?.metadata?.clientIp;
  return clientIp ? `ip:${clientIp}` : 'anonymous';
}

function exceededDecision(
  { budget, resetsInSeconds }: ExceededBudget,
  toolName: string,
  deniedBecause: string | undefined,
  pausable: boolean,
  effects: EffectsOfRun,
): BudgetDecision {
  const shownName = shownNameOf(toolName);
  const decision = deniedBecause ? 'denied' : budget.onExceeded;
  const reason =
    `Budget "${budget.name}" is used up: this caller reached ${budget.limit} ${UNIT_BY_COUNT[budget.counts]} ` +
    `in its ${budget.windowSeconds}-second window, which resets in ${resetsInSeconds} seconds, ` +
    `so the call to ${shownName} did not run${deniedBecause ? `; ${deniedBecause}` : ''}`;
  const advice = `${SUGGESTION_BY_DECISION[decision]}${pausable ? IF_PAUSED : ''}`;
  const suggestion = decision === 'denied' ? effects.say((_, unfinished) => `${advice}${unfinished}`) : advice;
  return {
    decision,
    reason,
    findings: [{ rule: BUDGET_EXCEEDED_RULE, message: reason, suggestion, toolName: shownName }],
  };
}

/** Once the store answers, only the calls that did not run may be sent again: the ones before may have had effects. */
function unavailableDecision(
  call: BudgetCall,
  effects: EffectsOfRun,
  atDispatch: boolean,
  pausable: boolean,
): BudgetDecision {
  const suggestion = effects.say(
    (soFar, unfinished) => {
      const did = whatRan(soFar);
      const before = did ? `${did} in this script` : 'Calls before this one in the script may already have run';
      return `${before}; once the budget store answers, send only the calls that did not run, in a new script${pausable ? IF_PAUSED : ''}${unfinished}`;
    },
    atDispatch ? call : undefined,
  );
  return {
    decision: 'denied',
    reason: UNAVAILABLE_REASON,
    findings: [
      {
        rule: BUDGET_UNAVAILABLE_RULE,
        message: UNAVAILABLE_REASON,
        suggestion,
        toolName: shownNameOf(call.toolName),
      },
    ],
  };
}

/** How a person approves a call over a budget, for one run. */
export interface BudgetApprovals {
  approvals: ReviewApprovals;
  /** Approval ids a person approved during this request; a budget's is spent by the one call it lets through. */
  grantedByPerson: Set<string>;
  /** Called when approvals let a call over a budget run. */
  onApproved?: () => void;
  /** Whether a person can approve: the Approval plugin is installed, or the client can answer an elicitation. */
  canApprove: boolean;
  /** The tools with effects this run already called, which approving a later call would run again. */
  effects?: EffectsOfRun;
  /** Whether the run can pause at the call at `callIndex`, so `codecall.resume` runs it without the calls before it. */
  canPause?: (callIndex?: number) => boolean;
  /** Called as the call at `callIndex` starts to claim the approvals that let it go on over a budget, at its tool. */
  onApprovedCall?: (callIndex: number) => void;
  /** The full name of the tool a call reaches; a call that reaches none gets its own refusal, never a budget's. */
  toolOf?: (call: BudgetCall) => string | undefined;
  /** Whether the tool a call names would run for the caller; a call it would not run gets its own refusal too. */
  runsFor?: (call: BudgetCall) => Promise<boolean>;
}

/** Gives a spent grant back. */
type Release = () => Promise<void>;
/** Spends an unspent grant for one call: its release, or undefined when another call spent it first. */
type GrantClaim = () => Promise<Release | undefined>;

/** One call's use of the budgets: admitted as it enters its tool, and its records counted when it ends. */
export interface BudgetedCall {
  /** The members of the call's dispatch context the tool flow calls. */
  readonly dispatch: {
    /** Throws on a count that is not a non-negative integer; a report after the call ended is counted at once. */
    onRecordsChanged(count: number): void;
    /**
     * As execute() starts: checks again, spends the grants the call needs and counts it, or throws to stop it. A call
     * that ended meanwhile, at its tool's time limit, gives back what it took and stops too.
     */
    beforeExecute(): Promise<void>;
  };
  /** The budgets' answer when they stopped the call as it entered its tool. */
  refusal?: BudgetVerdict;
  /** Counts the records the call reported, once. */
  end(): Promise<void>;
  /** Gives back what admitting the call took (its count, the grants it spent) when it stops before its tool starts. */
  cancel(): Promise<void>;
}

/** The budgets of one caller for one run: looked at before each call, spent and counted as it enters its tool. */
export class BudgetMeter {
  /** A count that could not be kept closes the rest of the run, since the stored counts are now short. */
  private countLost = false;
  private readonly pendingByCallIndex = new Map<number | undefined, PendingApproval>();
  private readonly effects: EffectsOfRun;

  constructor(
    private readonly store: CodeCallBudgetStore,
    private readonly caller: string,
    private readonly approval: BudgetApprovals,
    private readonly logger?: FrontMcpLogger,
  ) {
    this.effects = approval.effects ?? new EffectsOfRun();
  }

  /** The approvals this run's calls wait for. */
  get pendingApprovals(): Iterable<PendingApproval> {
    return this.pendingByCallIndex.values();
  }

  /** The approval the call at `callIndex` waits for, when the budgets stopped it. */
  pendingApprovalAt(callIndex: number | undefined): PendingApproval | undefined {
    return this.pendingByCallIndex.get(callIndex);
  }

  /** Early, to stop fast: allow, or a budget's answer when the call has no unspent grant over it. Spends nothing. */
  async check(call: BudgetCall): Promise<BudgetVerdict> {
    const { toolOf, runsFor } = this.approval;
    if (isBlockedSelfReference(call.toolName) || (toolOf && toolOf(call) === undefined)) return { decision: ALLOW };
    const exceeded = await this.exceededNow();
    // It asks the tool's own rules, so only about a call the budgets would stop
    if (exceeded?.length !== 0 && runsFor && !(await runsFor(call))) return { decision: ALLOW };
    try {
      return exceeded ? await this.verdictFor(call, exceeded) : this.unavailable(call, false);
    } catch (error: unknown) {
      this.warn('codecall: could not check the budgets', error);
      return this.unavailable(call, false);
    }
  }

  /** The budgets the caller is over, or undefined when that cannot be told. */
  private async exceededNow(): Promise<ExceededBudget[] | undefined> {
    if (this.countLost) return undefined;
    try {
      return await this.store.exceededOf(this.caller);
    } catch (error: unknown) {
      this.warn('codecall: could not check the budgets', error);
      return undefined;
    }
  }

  startCall(call: BudgetCall): BudgetedCall {
    let recordsChanged = 0;
    let ended = false;
    const admission: Release[] = [];
    const budgetedCall: BudgetedCall = {
      dispatch: {
        onRecordsChanged: (count) => {
          if (!Number.isSafeInteger(count) || count < 0) {
            throw new RangeError(`reportRecordsChanged needs a non-negative integer, not ${String(count)}`);
          }
          if (ended) void this.countRecords(count);
          else recordsChanged += count;
        },
        beforeExecute: async () => {
          const verdict = await this.admit(call, admission);
          const { decision } = verdict;
          if (decision.decision === 'allow') {
            if (!ended) return;
            await this.giveBack(admission.splice(0));
            throw new ExecutionEndedError(`tool "${shownNameOf(call.toolName)}"`);
          }
          budgetedCall.refusal = verdict;
          throw new PublicMcpError(messageOf(decision), STOPPED_AT_DISPATCH_CODE);
        },
      },
      end: async () => {
        if (ended) return;
        ended = true;
        if (recordsChanged > 0) await this.countRecords(recordsChanged);
      },
      cancel: () => this.giveBack(admission.splice(0)),
    };
    return budgetedCall;
  }

  /**
   * As the call enters its tool: counted at once, then kept only with grants for every budget that leaves it over. What
   * an admitted call took goes into `admission`, to give back if it stops before its tool starts.
   */
  private async admit(call: BudgetCall, admission: Release[]): Promise<BudgetVerdict> {
    if (this.countLost) return this.unavailable(call, true);
    const claimed: Release[] = [];
    let reservation: CallReservation | undefined;
    let admitted = false;
    try {
      reservation = await this.store.reserveCall(this.caller);
      const verdict = await this.verdictFor(call, reservation.exceeded, claimed);
      if (this.countLost) return this.unavailable(call, true);
      admitted = verdict.decision.decision === 'allow';
      return verdict;
    } catch (error: unknown) {
      this.countLost = true;
      this.warn('codecall: could not admit a call against the budgets', error);
      return this.unavailable(call, true);
    } finally {
      const taken = [...claimed, () => reservation?.release() ?? Promise.resolve()];
      if (admitted) admission.push(...taken);
      else await this.giveBack(taken);
    }
  }

  /** The budgets' answer for a call over `exceeded`; given `claimed`, it also claims the grants it needs into it. */
  private async verdictFor(call: BudgetCall, exceeded: ExceededBudget[], claimed?: Release[]): Promise<BudgetVerdict> {
    this.pendingByCallIndex.delete(call.callIndex);
    if (exceeded.length === 0) return { decision: ALLOW };
    const pausable = this.canPauseAt(call);
    const denying = exceeded.find(({ budget }) => budget.onExceeded === 'denied');
    const decisionOver = (over: ExceededBudget, deniedBecause?: string) =>
      exceededDecision(over, call.toolName, deniedBecause, pausable, this.effects);
    if (denying) return { decision: decisionOver(denying) };
    if (!this.approval.canApprove) return { decision: decisionOver(exceeded[0], NO_APPROVAL_CHANNEL) };
    const fullName = this.approval.toolOf?.(call);
    const grants: Array<{ over: ExceededBudget; reference: CodeCallApprovalReference; claim: GrantClaim }> = [];
    for (const over of exceeded) {
      const reference = this.approval.approvals.budgetReferenceFor({ ...call, fullName }, over.budget.name);
      const claim = await this.unspentGrantOf(reference);
      if (claim === 'denied') return { decision: decisionOver(over, REFUSED_BY_PERSON) };
      if (!claim) return this.waitForApproval(over, reference, call, claimed !== undefined, pausable);
      grants.push({ over, reference, claim });
    }
    if (!claimed) return { decision: ALLOW };
    // Before the first claim: should the run end meanwhile, the call goes on, as its grant is being spent
    if (call.callIndex !== undefined) this.approval.onApprovedCall?.(call.callIndex);
    for (const { over, reference, claim } of grants) {
      const release = await claim();
      if (!release) return this.waitForApproval(over, reference, call, true, pausable);
      claimed.push(release);
    }
    this.approval.onApproved?.();
    return { decision: ALLOW };
  }

  /**
   * A `needs_approval`, unless tools with effects already ran in a run that cannot pause there: approving would run
   * them again, as review answers. A run that can pause resumes from the call once a person approves it.
   */
  private waitForApproval(
    over: ExceededBudget,
    reference: CodeCallApprovalReference,
    call: BudgetCall,
    atDispatch: boolean,
    pausable: boolean,
  ): BudgetVerdict {
    const starting = atDispatch ? call : undefined;
    if (!pausable && this.effects.any(starting)) {
      return { decision: needsOwnScript(call.toolName, this.effects, starting) };
    }
    const pending = {
      reference,
      call: { toolName: call.toolName, args: call.args, fullName: this.approval.toolOf?.(call) },
    };
    this.pendingByCallIndex.set(call.callIndex, pending);
    return { decision: exceededDecision(over, call.toolName, undefined, pausable, this.effects), pending };
  }

  private canPauseAt(call: BudgetCall): boolean {
    return this.approval.canPause?.(call.callIndex) === true;
  }

  /** A claim on a grant of the reference no call spent yet, `denied` when a person refused it, else undefined. */
  private async unspentGrantOf(reference: CodeCallApprovalReference): Promise<GrantClaim | 'denied' | undefined> {
    const { approvals, grantedByPerson } = this.approval;
    if (grantedByPerson.has(reference.id)) {
      return async () => {
        if (!grantedByPerson.delete(reference.id)) return undefined;
        return async () => void grantedByPerson.add(reference.id);
      };
    }
    const recorded = await approvals.recordedGrantsOf(reference);
    if (recorded === 'denied') return 'denied';
    for (const { grantKey, countsUntil } of recorded) {
      if (await this.store.isSpent(grantKey)) continue;
      return async () => {
        const claimant = await this.store.claim(grantKey, countsUntil);
        return claimant === undefined ? undefined : () => this.store.release(grantKey, claimant);
      };
    }
    return undefined;
  }

  /** The answer when the budgets cannot be checked, naming the tools with effects that already ran in the run. */
  private unavailable(call: BudgetCall, atDispatch: boolean): BudgetVerdict {
    return { decision: unavailableDecision(call, this.effects, atDispatch, this.canPauseAt(call)) };
  }

  /** Gives back what an admission took; one that cannot be given back closes the rest of the run. */
  private async giveBack(releases: Release[]): Promise<void> {
    const results = await Promise.allSettled(releases.map((release) => release()));
    const failed = results.find((result) => result.status === 'rejected');
    if (!failed) return;
    this.countLost = true;
    this.warn('codecall: could not give back what a refused call took from the budgets', failed.reason);
  }

  private async countRecords(count: number): Promise<void> {
    try {
      await this.store.addRecords(this.caller, count);
    } catch (error: unknown) {
      this.countLost = true;
      this.warn('codecall: could not count records against the budgets', error);
    }
  }

  private warn(message: string, error: unknown): void {
    this.logger?.warn(message, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** The budgets of the caller a CodeCall tool serves, or undefined without `budgets`. */
export function budgetMeterOf(
  store: CodeCallBudgetStore | undefined,
  caller: BudgetCallerContext,
  approval: BudgetApprovals,
  logger?: FrontMcpLogger,
): BudgetMeter | undefined {
  return store && new BudgetMeter(store, budgetCallerOf(caller), approval, logger);
}

/** Enclave's review hooks with the budgets looked at first at each call, whether or not `review` is on. */
export function withBudgets(
  hooks: ReviewOptions | undefined,
  budgets: BudgetMeter | undefined,
): ReviewOptions | undefined {
  if (!budgets) return hooks;
  const reviewPre = hooks?.pre;
  return {
    ...hooks,
    pre: async (input) => {
      if (input.phase === 'call') {
        const { toolName, args, callIndex } = input;
        const { decision } = await budgets.check({ toolName, args, callIndex });
        if (decision.decision !== 'allow') return decision;
      }
      return reviewPre ? reviewPre(input) : ALLOW;
    },
  };
}
