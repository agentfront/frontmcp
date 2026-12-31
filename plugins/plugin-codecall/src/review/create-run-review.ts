import type { PreReviewInput, ReviewContext, ReviewerTool } from '@enclave-vm/core/worker';

import type { resultOwnerOf } from '@frontmcp/plugin-result-handles';
import { callerOf, getCallSurface, type ToolContext, type ToolEntry } from '@frontmcp/sdk';

import { DEFAULT_APPROVAL_MAX_AGE_SECONDS } from '../codecall.types';
import type CodeCallConfig from '../providers/code-call.config';
import { argumentsHashOf, reachedTool, type RunJournal } from '../runs/run-journal';
import type { CodeCallJournalEntry } from '../runs/run-record.types';
import {
  callNamesOf,
  checkCodeCallToolPolicy,
  isOfferedToCaller,
  readCodeCallPolicyConfig,
  toCodeCallPolicyTool,
  type JudgeTool,
} from '../security';
import { isOutOfReach, toolsInReach, toolsWithheldFromCaller } from '../security/codecall-discovery-authorities';
import type { CodeCallApprovalLedger } from './approval-ledger';
import { EffectsOfRun, type EffectsSoFar } from './effects-of-run';
import { ReviewApprovals, type ApprovalServiceView } from './review-approvals';
import { ReviewRules, type ReviewedTool } from './review-rules';
import type CodeCallReviewService from './review.service';
import { RunReview } from './run-review';
import { invokedToolsOf, scriptToolsOf, type ReviewedScript } from './script-tools';

/** Who a run is reviewed for, and what they may reach. */
export interface RunReviewCaller {
  scope: ToolContext['scope'];
  config: CodeCallConfig;
  authInfo: unknown;
  /** The policy's answer for each tool the script names: the one a call is made by, for a call of the run. */
  judge: JudgeTool<ToolEntry>;
  /** The script's own `allowedTools`, which only narrows. */
  allowedTools?: ReadonlySet<string>;
  /** `codecall.invoke`, whose one call runs right after its review. */
  directCall?: boolean;
  /** The arguments of that one call. */
  directArguments?: Record<string, unknown>;
  /** The Approval plugin's `this.approval`, when the plugin is installed. */
  approvalService?: ApprovalServiceView;
  /** Whether the client can answer an elicitation that asks a person to approve. */
  canElicit: boolean;
  /** Approval ids a person approved during this request; a call's is spent by the call it lets run. */
  granted: Set<string>;
  /** Called when an approval is found to count for the run. */
  onApproved?: () => void;
  /** Called when the call at `callIndex` spends an approval in `granted`. */
  onSpent?: (approvalId: string, callIndex: number) => void;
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

/** Whether any script may call a tool. */
function callableByScripts({ scope, config }: RunReviewCaller): (tool: ToolEntry) => boolean {
  const policyConfig = readCodeCallPolicyConfig(config);
  return (tool) => checkCodeCallToolPolicy(toCodeCallPolicyTool(tool, undefined, scope), policyConfig).allowed;
}

/** The tools a script of this caller may call: the ones any script may, without those no call of the caller reaches. */
async function callableByCaller(caller: RunReviewCaller): Promise<(tool: ToolEntry) => boolean> {
  const { scope, authInfo } = caller;
  const surface = getCallSurface();
  const offered = scope.tools
    .getTools(true)
    .filter(callableByScripts(caller))
    .filter((tool) => isOfferedToCaller(tool.metadata.availableWhen, surface));
  const callable = await toolsInReach(scope, authInfo, offered);
  return (tool) => callable.has(tool);
}

/** The tools a script may call, as the server's reviewers read them: names and descriptions. */
function reviewerToolsOf(caller: RunReviewCaller, isCallable: (tool: ToolEntry) => boolean): ReviewerTool[] {
  const callNameOf = callNamesOf(caller.scope);
  return caller.scope.tools
    .getTools(true)
    .filter(isCallable)
    .map((tool) => ({ name: callNameOf(tool), description: tool.metadata.description ?? '' }));
}

/** The approvals people granted this caller for this script, which the review and the budgets read. */
export function approvalsOf(
  caller: Pick<
    RunReviewCaller,
    | 'authInfo'
    | 'approvalService'
    | 'granted'
    | 'onApproved'
    | 'onSpent'
    | 'approvalLedger'
    | 'runId'
    | 'journal'
    | 'reviewersOnly'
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
    onApproved: caller.onApproved,
    onSpent: caller.onSpent,
    ledger: caller.approvalLedger,
    runId: caller.runId,
    forRunOnly: caller.reviewersOnly,
    isOver: () => caller.journal?.isClosed === true,
  });
}

/** Whether running a tool again repeats no effect: it is marked read-only, and not destructive. */
export function isReadOnly({ metadata: { annotations } }: ToolEntry): boolean {
  return annotations?.readOnlyHint === true && annotations.destructiveHint !== true;
}

/** Whether the tool a recorded call ran is read-only. */
function ranReadOnlyTool(caller: RunReviewCaller, { tool, fullName, position }: CodeCallJournalEntry): boolean {
  const access = caller.judge(tool, position - 1);
  if (!access.allowed || access.entry.fullName !== (fullName ?? access.entry.fullName)) return false;
  return isReadOnly(access.entry);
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
  const entries = [...(journal?.entriesSoFar() ?? []), ...(journal?.replay?.callsNotMade ?? [])];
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

/**
 * Whether a tool call reached its tool, or had not ended as the run did, wherever it was. A client signal's stop kept a
 * moot call from its tool.
 */
function mayHaveRun(journal: RunJournal | undefined, entry: CodeCallJournalEntry): boolean {
  if (entry.kind !== undefined || journal?.isMoot(entry.position)) return false;
  return reachedTool(entry) || journal?.isOnItsWay(entry) === true;
}

/** The effects of the calls of `entries`, by whether they ended. */
function effectsIn(caller: RunReviewCaller, entries: readonly CodeCallJournalEntry[]): EffectsSoFar {
  const ran = new Set<string>();
  const started = new Set<string>();
  const calledOff = new Set<string>();
  for (const entry of entries) {
    if (ranReadOnlyTool(caller, entry)) continue;
    if (entry.outcome === 'unfinished') started.add(entry.tool);
    else (reachedTool(entry) ? ran : calledOff).add(entry.tool);
  }
  const without = (tools: Set<string>, ...others: Array<Set<string>>) =>
    [...tools].filter((tool) => !others.some((other) => other.has(tool)));
  return { ran: [...ran], started: without(started, ran), calledOff: without(calledOff, ran, started) };
}

/**
 * The tools with effects whose calls reached the tool in the run so far, or have not ended; given the call that is
 * starting, its own entry is left out.
 */
export function effectsSoFarOf(caller: RunReviewCaller): (starting?: JournaledCall) => EffectsSoFar {
  return (starting) =>
    effectsIn(
      caller,
      entriesBefore(caller.journal, starting).filter((entry) => mayHaveRun(caller.journal, entry)),
    );
}

/**
 * The same of the calls other than the ones at `positions`. A call at `entered` reached its tool before a client signal
 * stopped it, so it counts although its retry runs it again.
 */
export function effectsBesidesOf(
  caller: RunReviewCaller,
  positions?: ReadonlySet<number>,
  entered?: ReadonlySet<number>,
): EffectsSoFar {
  const reached = (entry: CodeCallJournalEntry) =>
    mayHaveRun(caller.journal, entry) || (entry.kind === undefined && entered?.has(entry.position) === true);
  return effectsIn(
    caller,
    entriesBefore(caller.journal).filter((entry) => !positions?.has(entry.position) && reached(entry)),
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
  // The calls that reach their tool, although it was withheld before the script ran
  const reaching = new Set<number | undefined>();
  const isWithheld = (name: string, callIndex?: number): boolean => {
    const access = caller.judge(name, callIndex);
    return access.allowed && withheld.has(access.entry.fullName);
  };
  const reaches = async (input: PreReviewInput): Promise<boolean> => {
    if (input.phase === 'script' && !caller.directArguments) return true;
    const [name, args, callIndex] =
      input.phase === 'call' ? [input.toolName, input.args, input.callIndex] : ['', caller.directArguments, undefined];
    const access = caller.judge(name, callIndex);
    if (!access.allowed || !withheld.has(access.entry.fullName)) return true;
    if (await isOutOfReach(caller.scope, caller.authInfo, access.entry, args ?? {})) return false;
    reaching.add(callIndex);
    return true;
  };
  const toolOf = (name: string, callIndex?: number): ReviewedTool | undefined => {
    const access = caller.judge(name, callIndex);
    if (!access.allowed || (isWithheld(name, callIndex) && !reaching.has(callIndex))) return undefined;
    if (caller.allowedTools && !caller.allowedTools.has(name)) return undefined;
    const { entry } = access;
    const { name: ownName, fullName, metadata } = entry;
    return { name: ownName, fullName, annotations: metadata.annotations, inputSchema: entry.getInputJsonSchema() };
  };
  const judgedTool = (name: string, callIndex?: number): ToolEntry | undefined => {
    const access = caller.judge(name, callIndex);
    return access.allowed ? access.entry : undefined;
  };
  const isCallable = service.hasReviewers ? await callableByCaller(caller) : () => false;
  const scriptTools = (script: ReviewedScript) =>
    caller.directCall
      ? invokedToolsOf(script, judgedTool, caller.scope)
      : scriptToolsOf(script, caller.scope, isCallable);
  const hasApprovalChannel = caller.approvalService !== undefined || caller.canElicit;
  const rules =
    options.rules === false || caller.reviewersOnly
      ? undefined
      : new ReviewRules({ rules: options.rules, toolOf, isWithheld, hasApprovalChannel });
  const approvals = approvalsOf(caller, scriptHash, service);
  return new RunReview({
    rules,
    hasApprovalChannel,
    effects,
    canPause: caller.canPause,
    onApprovedCall: (callIndex) => caller.journal?.markApproved(callIndex),
    spendsAtScriptReview: caller.directCall === true,
    replaysRecord: caller.reviewersOnly === true || caller.journal?.replay?.replaysRun === true,
    reviewers: async () => (service.hasReviewers ? service.reviewersFor(reviewerToolsOf(caller, isCallable)) : []),
    ...(service.hasReviewers && { scriptTools }),
    toolOfCall: (name, callIndex) => judgedTool(name, callIndex)?.fullName,
    reaches,
    approvals,
    timeoutMs: options.timeoutMs,
  });
}
