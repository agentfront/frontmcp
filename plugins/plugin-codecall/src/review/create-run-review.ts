import type { PreReviewInput, ReviewContext, ReviewerTool } from '@enclave-vm/core/worker';

import type { resultOwnerOf } from '@frontmcp/plugin-result-handles';
import { callerOf, type ToolEntry } from '@frontmcp/sdk';

import { DEFAULT_APPROVAL_MAX_AGE_SECONDS } from '../codecall.types';
import type CodeCallConfig from '../providers/code-call.config';
import { argumentsHashOf, reachedTool, type RunJournal } from '../runs/run-journal';
import type { CodeCallJournalEntry } from '../runs/run-record.types';
import {
  checkCodeCallToolAccess,
  checkCodeCallToolPolicy,
  readCodeCallPolicyConfig,
  toCodeCallPolicyTool,
} from '../security';
import { isCallAllowed, isSwitchedOffNow, toolsWithheldFromCaller } from '../security/codecall-discovery-authorities';
import type { CodeCallApprovalLedger } from './approval-ledger';
import { EffectsOfRun, type EffectsSoFar } from './effects-of-run';
import { ReviewApprovals, type ApprovalServiceView } from './review-approvals';
import { NO_APPROVAL_OF_ARGUMENTS, ReviewRules, type ApprovalCall, type ReviewedTool } from './review-rules';
import type CodeCallReviewService from './review.service';
import { RunReview, type DestructiveCall } from './run-review';

/** Who a run is reviewed for, and what they may reach. */
export interface RunReviewCaller {
  scope: { tools: { getTools(includeHidden: boolean): ToolEntry[] } };
  config: CodeCallConfig;
  authInfo: unknown;
  surface?: string;
  /** The script's own `allowedTools`, which only narrows. */
  allowedTools?: ReadonlySet<string>;
  /** `codecall:invoke`: the `directCalls` options apply too. */
  directCall?: boolean;
  /** The one call `codecall:invoke` makes, which is reviewed as a script. */
  invoked?: ApprovalCall;
  /** The Approval plugin's `this.approval`, when the plugin is installed. */
  approvalService?: ApprovalServiceView;
  /** Whether the client can answer an elicitation that asks a person to approve. */
  canElicit: boolean;
  /** Approval ids a person approved during this request; a call's is spent by the call it lets run. */
  granted: Set<string>;
  /** What the Approval plugin's grants of review approvals let through, while `review` is set. */
  approvalLedger?: CodeCallApprovalLedger;
  /** The run reviewed, which holds a grant of its whole script for itself and its resumes. */
  runId?: string;
  /** The journal of the run, whose calls that reached their tool are the run's effects so far. */
  journal?: RunJournal;
  /** Only the server's reviewers, not the built-in rules: for a call the run's own review checks with the rules. */
  reviewersOnly?: boolean;
  /** Whether the run can pause at the call asked about now, so an approval resumes it from there. */
  canPause?: () => boolean;
}

/** The tool context a review runs for: the call it serves, and who made it. */
export type ReviewCallerContext = Parameters<typeof resultOwnerOf>[0];

/**
 * What the review hooks receive as `context`: the verified session, the signed-in subject with its issuer and tenant,
 * and the surface. A subject is unique only within its issuer, and in its tenant.
 */
export function reviewContextOf(caller: ReviewCallerContext, surface: string | undefined): ReviewContext {
  const request = caller.tryGetContext();
  const session = request?.verifiedSessionId ?? null;
  const subject = caller.auth.isAnonymous ? null : (caller.auth.user.sub ?? null);
  const name = subject === null ? undefined : callerOf(request?.authInfo);
  return { session, subject, issuer: name?.issuer || null, tenant: name?.tenant ?? null, surface: surface ?? null };
}

function approvalContextOf(authInfo: unknown): { type: string; identifier: string } | undefined {
  const context = (authInfo as { extra?: Record<string, unknown> } | undefined)?.extra?.['approvalContext'];
  const { type, identifier } = (context ?? {}) as { type?: unknown; identifier?: unknown };
  return typeof type === 'string' && typeof identifier === 'string' ? { type, identifier } : undefined;
}

/** The tools any script may call, as the server's reviewers read them: names and descriptions. */
function reviewerToolsOf(caller: RunReviewCaller): ReviewerTool[] {
  const policyConfig = readCodeCallPolicyConfig(caller.config);
  return caller.scope.tools
    .getTools(true)
    .filter(
      (tool) => checkCodeCallToolPolicy(toCodeCallPolicyTool(tool, undefined, caller.scope), policyConfig).allowed,
    )
    .map((tool) => ({ name: tool.name, description: tool.metadata.description ?? '' }));
}

/** Whose calls, and by which options, a name reaches a tool for. */
type ReachingCaller = Pick<RunReviewCaller, 'scope' | 'config' | 'surface' | 'directCall'>;

/** The tool a name reaches for the caller now; undefined when the policy withholds it, or there is none. */
function reachedToolOf({ scope, config, surface, directCall }: ReachingCaller, name: string): ToolEntry | undefined {
  const access = checkCodeCallToolAccess<ToolEntry>(scope, config, name, { surface, directCall });
  return access.allowed ? access.entry : undefined;
}

/** The approvals people granted this caller for this script, which the review and the budgets read. */
export function approvalsOf(
  caller: ReachingCaller &
    Pick<
      RunReviewCaller,
      'authInfo' | 'approvalService' | 'granted' | 'approvalLedger' | 'runId' | 'journal' | 'reviewersOnly'
    >,
  scriptHash: string,
  service?: CodeCallReviewService,
): ReviewApprovals {
  return new ReviewApprovals({
    scriptHash,
    policyVersion: service?.policyVersion ?? '',
    maxAgeMs: (service?.options.approvalMaxAgeSeconds ?? DEFAULT_APPROVAL_MAX_AGE_SECONDS) * 1000,
    service: caller.approvalService,
    approvalContext: approvalContextOf(caller.authInfo),
    granted: caller.granted,
    fullNameOf: (toolName) => reachedToolOf(caller, toolName)?.fullName,
    ledger: caller.approvalLedger,
    runId: caller.runId,
    forRunOnly: caller.reviewersOnly,
    isOver: () => caller.journal?.isClosed === true,
  });
}

/** Whether a tool is marked read-only and not destructive, so running it again repeats no effect. */
function onlyReads(annotations: ReviewedTool['annotations']): boolean {
  return annotations?.readOnlyHint === true && annotations.destructiveHint !== true;
}

/** A call as the journal recorded it: its tool and its arguments. */
export interface JournaledCall {
  toolName: string;
  args: unknown;
}

/**
 * The entries of the run so far, with the recorded calls a resumed run has not made again yet, and without the one
 * unfinished entry of `call`, the call that is starting.
 */
function entriesBefore(journal: RunJournal | undefined, call?: JournaledCall): CodeCallJournalEntry[] {
  const entries = [...(journal?.entriesSoFar() ?? []), ...(journal?.callsNotMade ?? [])];
  if (!call) return entries;
  const argumentsHash = argumentsHashOf(call.args);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.outcome !== 'unfinished' || entry.tool !== call.toolName || entry.argumentsHash !== argumentsHash)
      continue;
    entries.splice(index, 1);
    break;
  }
  return entries;
}

/** Whether a tool call reached its tool, or had not ended as the run did, wherever it was. */
function mayHaveRun(journal: RunJournal | undefined, entry: CodeCallJournalEntry): boolean {
  return entry.kind === undefined && (reachedTool(entry) || journal?.isOnItsWay(entry) === true);
}

/** The effects of the calls of `entries`, by whether they ended. */
function effectsIn(caller: RunReviewCaller, entries: readonly CodeCallJournalEntry[]): EffectsSoFar {
  const ran = new Set<string>();
  const started = new Set<string>();
  const calledOff = new Set<string>();
  for (const entry of entries) {
    if (onlyReads(reachedToolOf(caller, entry.tool)?.metadata.annotations)) continue;
    if (entry.outcome === 'unfinished') started.add(entry.tool);
    else (reachedTool(entry) ? ran : calledOff).add(entry.tool);
  }
  const without = (tools: Set<string>, ...others: Array<Set<string>>) =>
    [...tools].filter((tool) => !others.some((other) => other.has(tool)));
  return { ran: [...ran], started: without(started, ran), calledOff: without(calledOff, ran, started) };
}

/**
 * The tools that do not only read (see {@link onlyReads}) whose calls reached the tool in the run so far, or have not
 * ended; given the call that is starting, its own entry is left out.
 */
export function effectsSoFarOf(caller: RunReviewCaller): (starting?: JournaledCall) => EffectsSoFar {
  return (starting) =>
    effectsIn(
      caller,
      entriesBefore(caller.journal, starting).filter((entry) => mayHaveRun(caller.journal, entry)),
    );
}

/** The review of one script for this caller: its rules, the server's reviewers and the approvals people granted. */
export async function createRunReview(
  service: CodeCallReviewService,
  caller: RunReviewCaller,
  scriptHash: string,
  effects = new EffectsOfRun(effectsSoFarOf(caller)),
): Promise<RunReview> {
  const { options } = service;
  const withheld = await toolsWithheldFromCaller(caller.scope, caller.authInfo);
  const entryOf = (name: string): ToolEntry | undefined => {
    return (caller.allowedTools?.has(name) ?? true) ? reachedToolOf(caller, name) : undefined;
  };
  const toolOf = (name: string): ReviewedTool | undefined => {
    const entry = entryOf(name);
    if (!entry || withheld.has(entry.fullName)) return undefined;
    return { name: entry.name, annotations: entry.metadata.annotations, inputSchema: entry.getInputJsonSchema() };
  };
  const destructiveCallOf = async (input: PreReviewInput): Promise<DestructiveCall | undefined> => {
    const call = input.phase === 'call' ? { toolName: input.toolName, args: input.args } : caller.invoked;
    if (!call) return undefined;
    const entry = entryOf(call.toolName);
    // The name reaches no tool, so there is nothing to approve
    if (!entry) return { call, allowed: false };
    if (entry.metadata.annotations?.destructiveHint !== true) return undefined;
    if (await isSwitchedOffNow(caller.scope, entry)) return { call, allowed: false };
    return { call, allowed: await isCallAllowed(caller.scope, caller.authInfo, entry, call.args) };
  };
  const hasApprovalChannel = caller.approvalService !== undefined || caller.canElicit;
  const rules =
    options.rules === false || caller.reviewersOnly
      ? undefined
      : new ReviewRules({ rules: options.rules, toolOf, hasApprovalChannel });
  const asksForDestructive = rules !== undefined && options.rules !== false && options.rules.destructive;
  // The `destructive` rule judges a call with its arguments
  const judgesAtCall = options.rules !== false && options.rules.destructive && !options.rules.availability;
  const approvals = approvalsOf(caller, scriptHash, service);
  return new RunReview({
    rules,
    hasApprovalChannel,
    asksForDestructive,
    effects,
    canPause: caller.canPause,
    onApprovedCall: (callIndex) => caller.journal?.markApproved(callIndex),
    spendsAtScriptReview: caller.directCall === true,
    replaysRecord: caller.reviewersOnly === true || caller.journal?.replay?.replaysRun === true,
    ...(caller.reviewersOnly && { noApprovalReason: NO_APPROVAL_OF_ARGUMENTS }),
    ...(judgesAtCall && { destructiveCallOf }),
    reviewers: async () => (service.hasReviewers ? service.reviewersFor(reviewerToolsOf(caller)) : []),
    approvals,
    timeoutMs: options.timeoutMs,
  });
}
