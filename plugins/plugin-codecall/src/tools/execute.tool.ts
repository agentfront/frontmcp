// file: libs/plugins/src/codecall/tools/execute.tool.ts

import {
  failureOf,
  getCallSurface,
  isInputRequired,
  passesThroughCallTool,
  runInInputScope,
  toMcpError,
  Tool,
  ToolContext,
  ToolNotFoundError,
  type McpError,
  type ToolEntry,
} from '@frontmcp/sdk';
import { canonicalJson, escapeControlCharacters, sha256Hex } from '@frontmcp/utils';

import { budgetMeterOf, withBudgets, type BudgetCall, type BudgetMeter } from '../budgets/budget-meter';
import { CodeCallBudgetStoreToken } from '../budgets/budget-store';
import type { CodeCallToolDescription, CodeCallVmEnvironment } from '../codecall.symbol';
import {
  createPublicToolCallError,
  createToolCallError,
  TOOL_CALL_ERROR_CODES,
  type CallToolOptions,
  type ToolCallError,
  type ToolCallErrorCode,
  type ToolCallResult,
} from '../errors';
import type { KeptValueCalls } from '../kept-values/kept-value-calls';
import { keptNamesOf } from '../kept-values/kept-value-script';
import { KeptValueStoreToken } from '../kept-values/kept-value.types';
import CodeCallConfig, { extractionThresholdOf, rapidEnumerationThresholdOf } from '../providers/code-call.config';
import {
  ANOTHER_CALL_REASON,
  approvalAnswerSchema,
  approvalQuestionOf,
  clientCanElicit,
  inApprovalScope,
  MAX_APPROVALS_ASKED,
  NOT_PAUSED_REASON,
  NOT_SETTLED_REASON,
  NOT_SHOWN_REASON,
  TOOL_GONE_REASON,
  type ApprovalSubject,
} from '../review/approval-elicitation';
import { CodeCallApprovalLedgerToken } from '../review/approval-ledger';
import {
  approvalsOf,
  createRunReview,
  effectsBesidesOf,
  effectsSoFarOf,
  isReadOnly,
  reviewContextOf,
  type RunReviewCaller,
} from '../review/create-run-review';
import { anyCalled, EffectsOfRun, type EffectsSoFar } from '../review/effects-of-run';
import { ApprovalServiceViewToken } from '../review/review-approvals';
import { invocationScriptOf, reviewInvocation } from '../review/review-invocation';
import {
  callsStillRunning,
  reviewDecisionOf,
  reviewResultOf,
  saysOfCalls,
  unpausedResultOf,
  withCallsNow,
  withNextStep,
  withNote,
  withUnfinishedCalls,
  type CodeCallReviewResult,
} from '../review/review-result';
import CodeCallReviewService from '../review/review.service';
import { reviewOutcomeOf, type PendingApproval, type RunReview } from '../review/run-review';
import { withCallIdempotencyKey, type ScriptToolCall } from '../runs/call-idempotency-key';
import { markClientStop, markRefusedBeforeTool, markToolReached, trackCallStage } from '../runs/call-stage';
import {
  CARRIES_RUNS,
  carryingExchangeOf,
  executeRequestKeyOf,
  runScopeOf,
  type CarryingExchange,
} from '../runs/run-continuation';
import { argumentsHashOf, callKeyOf, journalMetadataOf, jsonBytes, reachedTool, RunJournal } from '../runs/run-journal';
import {
  clientPausedRunOf,
  continuationAt,
  correctedCallNotRunOf,
  pausableSoFar,
  pausedAnswerOf,
  pausedRunOf,
  pendingCallOf,
  retrySourceOf,
  sentArgumentsOf,
  unfinishedCallsOf,
  type PausedRun,
} from '../runs/run-pause';
import type { CodeCallPausedRunRecord, CodeCallRunInput, CodeCallRunStore } from '../runs/run-record.store';
import {
  CodeCallRunStoreToken,
  type CodeCallJournalEntry,
  type CodeCallRunContinuation,
  type CodeCallRunPause,
  type CodeCallRunRecord,
} from '../runs/run-record.types';
import { isReplayable, RUN_DIVERGED, RunReplay, type RunReplaySource } from '../runs/run-replay';
import { RunSpans, RunTelemetryToken } from '../runs/run-spans';
import { traceOf } from '../runs/run-trace';
import {
  asCodeCallDispatch,
  assertNotSelfReference,
  callNamesOf,
  checkCodeCallToolAccess,
  checkCodeCallToolPolicy,
  isBlockedSelfReference,
  isJudgedTool,
  isOfferedToCaller,
  judgeEachCallOnce,
  readCodeCallPolicyConfig,
  resolveCodeCallTool,
  toCodeCallPolicyTool,
  type CodeCallToolAccess,
  type JudgeTool,
} from '../security';
import { hidingFromCaller, isOutOfReach, toolsWithheldFromCaller } from '../security/codecall-discovery-authorities';
import { AuditLoggerService } from '../services/audit-logger.service';
import EnclaveService from '../services/enclave.service';
import { ExecutionEndedError } from '../services/runtime/execution-gate';
import { argumentsRefusalOf } from '../services/runtime/sequence-checks.adapter';
import { buildToolNamespaces, extractResultFromCallToolResult, toPlainJson } from '../utils';
import { toClientErrorMessage } from '../utils/client-error-message';
import { requestCancelledError, untilCancelled } from '../utils/request-cancelled';
import { reachedToolOf, toolNoLongerAllowed, type ReachedTool, type ResultsCaller } from './allowed-tools';
import { CallInRequest } from './call-in-request';
import {
  executeToolDescription,
  executeToolInputSchema,
  executeToolOutputSchema,
  type CodeCallExecuteResult,
  type CodeCallNeedsApprovalResult,
  type ExecuteToolInput,
} from './execute.schema';
import {
  CANCEL_FIRST,
  claimPausedRun,
  keptAnswersLimitError,
  NOT_KEPT_REASON,
  notResumedAnswer,
  readPausedRun,
  requestAnsweredError,
  runAlreadyContinuedError,
  runCancelledError,
  runContinuationMismatchError,
  runLookupFailedError,
  runNeedsReplayedCallsError,
  runNotFoundError,
  runNotPausedError,
  UNVERIFIED_RETRY,
} from './paused-runs';

/** A paused run that `codecall.resume`, or a client's retry, runs again: its first start, and what it replays. */
export interface ResumedRun {
  startedAt: string;
  source: RunReplaySource;
  /** The pause it resumes, kept again by {@link keepPaused}. */
  pause: CodeCallRunPause;
  /** Keeps the run paused and releases its claim, for a resumed run that ended before any call; false once expired. */
  keepPaused: () => Promise<boolean>;
  /** The request linked to the pause, unlinked once the run ends, unless it was kept paused there or paused again. */
  link?: string;
}

/** One run of the script, with its journal and, when they are on, its review and its budgets. */
interface ReviewedAttempt {
  result: CodeCallExecuteResult;
  journal: RunJournal;
  review?: RunReview;
  budgets?: BudgetMeter;
  /** The tools that are not read-only and that the run called, and what its findings say of them. */
  effects: EffectsOfRun;
  /** Whether this caller can discover the tool, so that an answer may name it for a call that did not get there. */
  maySee: (tool: string) => boolean;
  /** The approvals a person gave the run that no call spent, and by its place in the run the one each call spent. */
  approvals: { granted: Set<string>; spentAt: ReadonlyMap<number, string> };
  /** The calls that reached the host in the attempts before this one, after a person approved. */
  callsBefore?: number;
  /** The signal that stopped the run for the client: the run is kept, then it goes out. */
  stoppedFor?: unknown;
  /** The positions of the calls that failed with a client signal themselves. */
  stoppedAt?: ReadonlySet<number>;
  /** The position of the call whose signal goes out: the one call the client's answer lets run again. */
  signalAt?: number;
  /** The positions of the calls that failed with a client signal after they entered their tool. */
  enteredAt?: ReadonlySet<number>;
  /** Set when the signal is the request for the person's approval CodeCall asked itself (protocol 2026-07-28). */
  askedClient?: true;
  /** Set when nobody approved what the run stopped at: its `denied` says what ran before, once the run has ended. */
  unapproved?: true;
  /**
   * The tools with effects that calls other than the ones at `positions` reached in the run, with the calls at
   * `entered`, which a client signal stopped after they entered their tool.
   */
  effectsBesides: (positions?: ReadonlySet<number>, entered?: ReadonlySet<number>) => EffectsSoFar;
}

/** Thrown by a run a client signal stopped: `result` is what its record keeps, `signal` what the client gets. */
class RunStoppedForClient extends Error {
  constructor(
    readonly signal: unknown,
    readonly result: CodeCallExecuteResult,
    readonly positions: ReadonlySet<number>,
    readonly signalAt: number | undefined,
    readonly entered: ReadonlySet<number>,
  ) {
    super('the run stopped for its client');
  }
}

/** The result of a run whose request was cancelled: nobody gets it, and the run's record says `cancelled`. */
const CANCELLED_RESULT: CodeCallExecuteResult = {
  status: 'runtime_error',
  error: { source: 'script', name: 'AbortError', message: 'The request was cancelled' },
};

/** What a tool that stopped the run waits for, as the run's `tool_error` says it, by the signal's code. */
const NEEDS_BY_CODE: Readonly<Record<string, string>> = {
  INPUT_REQUIRED: 'input from the client',
  ELICITATION_FALLBACK: 'input from the client',
  TOOL_CREDENTIALS_REQUIRED: 'the user to connect an account',
  AUTHORIZATION_REQUIRED: 'the user to authorize an app',
  MISSING_REQUIRED_CLIENT_CAPABILITY: 'a capability the client did not declare',
};

/** Why a run cannot wait for the client while its request finds no place to keep answers (see `CallInRequest.mayAsk`). */
const UNKEPT = 'the server keeps as many answers of earlier calls as it may';

/** The code of the signal a run stopped for. */
function signalCodeOf(signal: unknown): string {
  const { code } = failureOf(signal) as { code?: unknown };
  return typeof code === 'string' ? code : 'CLIENT_SIGNAL';
}

/**
 * A stop for the client that could not pause, when its retry could repeat a call (#1752): the retry of
 * `codecall.resume` finds the run no longer paused, and the retry of `codecall.execute` runs the script again, so a
 * call with effects besides the stopped ones would run twice, and a call a `codecall.resume` corrected (`isResumed`, for
 * both) would run with the arguments of the script. The run ends `tool_error` instead, saying to call the tool on its
 * own, and the signal does not go out. Undefined when the retry does none of that.
 */
function unretriedStopOf(attempt: ReviewedAttempt, isResumed: boolean): CodeCallExecuteResult | undefined {
  const { stoppedFor, signalAt, enteredAt } = attempt;
  if (stoppedFor === undefined) return undefined;
  // Only the call whose request goes out is asked again: a call beside it that asked too after it entered its tool ran
  const effects = attempt.effectsBesides(signalAt === undefined ? undefined : new Set([signalAt]), enteredAt);
  if (isResumed) {
    return unwaitedStopOf(attempt, 'the run could not be kept paused, and a retry could not go on with it');
  }
  if (!anyCalled(effects)) return undefined;
  const alreadyRan =
    effects.ran.length > 0 ? `${effects.ran.map((name) => `"${name}"`).join(', ')} already ran, and ` : '';
  return unwaitedStopOf(attempt, `${alreadyRan}a retry would run the script again`);
}

/** What a run answers instead of the signal it stopped for, when it cannot wait for the client for the reason `why`. */
function unwaitedStopOf(
  { stoppedFor, result, effects }: ReviewedAttempt,
  why: string,
): CodeCallExecuteResult | undefined {
  if (result.status !== 'tool_error') return undefined;
  const { toolName } = result.error;
  const needs = NEEDS_BY_CODE[signalCodeOf(stoppedFor)] ?? 'the client';
  const message = effects.say(
    (_, unfinished) =>
      `Tool "${toolName}" needs ${needs}, which this run cannot wait for: ${why}. ` +
      `Call "${toolName}" on its own with codecall.invoke, then run what is left of the script${unfinished}.`,
  );
  return { status: 'tool_error', error: { ...result.error, message } };
}

/**
 * A stop for the client whose run is kept paused, when the client's retry could not find that pause: the request could
 * not be linked to it, and the signal carries no continuation. The run answers paused instead, saying to resume it,
 * and the signal does not go out, so the retry does not run the script again.
 */
function resumeInsteadOf(attempt: ReviewedAttempt, runId: string, pause: CodeCallRunPause): CodeCallExecuteResult {
  const { result, stoppedFor } = attempt;
  const paused = { runId, paused: pausedAnswerOf(pause) };
  if (result.status !== 'tool_error') return { ...result, ...paused };
  const { toolName } = result.error;
  const needs = NEEDS_BY_CODE[signalCodeOf(stoppedFor)] ?? 'the client';
  const message =
    `Tool "${toolName}" needs ${needs}. The run is paused before that call: once that is done, continue it with ` +
    `codecall.resume and runId "${runId}". Running the script again would repeat the calls that already ran.`;
  return { status: 'tool_error', error: { ...result.error, message }, ...paused };
}

/**
 * The approvals a person gave a run that the calls it keeps did not spend: what a call spent that is made again is
 * there for it, so the person is asked about it once.
 */
function unspentApprovalsOf(
  { granted, spentAt }: ReviewedAttempt['approvals'],
  kept: ReadonlyArray<{ position: number }> = [],
): string[] {
  const keptAt = new Set(kept.map(({ position }) => position - 1));
  const spentByOthers = [...spentAt].filter(([callIndex]) => !keptAt.has(callIndex)).map(([, id]) => id);
  return [...new Set([...granted, ...spentByOthers])];
}

/**
 * The input scope of what a run stopped for is asked in: the run and the call (or the script), apart from the requests
 * of the call's own tool, so a retry answers each question once, and two identical calls are two questions. An equal
 * call may have used the approval given for this one: with `timesApproved`, how often the run was given it already, the
 * next question is another one, also in a run that goes on from its pause.
 */
function stoppedScopeOf(runId: string, journal: RunJournal, timesApproved: number): string {
  const stopped = journal.entriesSoFar().find((entry) => entry.decision?.decision === 'needs_approval');
  const scope = `codecall/${runId}/${stopped?.position ?? 'script'}`;
  return timesApproved > 0 ? `${scope}/after-${timesApproved}` : scope;
}

/**
 * The call a run stopped at for an approval, as {@link callKeyOf} names it, and whether it is another one than the
 * person answered about: the script did not make all the `answered` calls this time. Neither for an approval asked for
 * before the script made any call, which is the same one when the script runs again.
 */
function stoppedCallOf(
  journal: RunJournal,
  { reference }: PendingApproval,
  answered: ReadonlySet<string>,
): { stoppedAt?: string; isAnotherCall: boolean } {
  const made = new Set(journal.entriesSoFar().map((entry) => callKeyOf(entry.tool, entry.argumentsHash)));
  const stoppedAt = callKeyOf(reference.toolName, reference.argumentsHash);
  if (!made.has(stoppedAt)) return { isAnotherCall: false };
  return { stoppedAt, isAnotherCall: [...answered].some((call) => !made.has(call)) };
}

/** The tools whose results a paused run replays from its record. */
function replayedToolsOf(run: CodeCallPausedRunRecord): ReachedTool[] {
  return run.journal
    .filter(({ outcome }) => outcome === 'success')
    .map(({ tool, fullName, arguments: args }) => ({ tool, fullName, ...(args && { arguments: args }) }));
}

/** How many tools that already ran a refusal names. */
const MAX_NAMED_TOOLS = 10;

/**
 * Says which tools a run that is not continued called, also those that failed once they ran, so that its script is not
 * sent again as it is. Undefined when it called none.
 */
function alreadyRanIn(journal: readonly CodeCallJournalEntry[]): string | undefined {
  const calls = new Map<string, number>();
  for (const entry of journal) {
    if (entry.kind === undefined && entry.outcome !== 'unfinished' && reachedTool(entry))
      calls.set(entry.tool, (calls.get(entry.tool) ?? 0) + 1);
  }
  if (calls.size === 0) return undefined;
  const names = [...calls].map(([tool, count]) => (count > 1 ? `"${tool}" (${count} calls)` : `"${tool}"`));
  const more = names.length - MAX_NAMED_TOOLS;
  const named = `${names.slice(0, MAX_NAMED_TOOLS).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  return `${named} already ran`;
}

/** The attempt of a run that stopped at a call, or a script, nobody approved: it is `denied`, and says why. */
function unapprovedAttemptOf(attempt: ReviewedAttempt, reason: string, why: string): ReviewedAttempt {
  return { ...attempt, result: { status: 'denied', reason: `${reason}; ${why}` }, unapproved: true };
}

/**
 * The result of a run that ended, with what it says of the run's calls as they stand now. One that failed names those
 * that had not ended: after it, of the calls that had not reached their tools, only one that used an approval runs. The
 * `denied` of a run nobody approved also names the calls that ran before, with those of the run it resumed that its
 * script left out this time. One that stays paused names none: its resume goes on from them, and a new script with the
 * calls that did not run would make the paused call too. Any result says so when the call the run was resumed with
 * corrected arguments for did not run with them.
 */
function endedResultOf(
  result: CodeCallExecuteResult,
  { result: ended, journal, effects, maySee, unapproved }: ReviewedAttempt,
): CodeCallExecuteResult {
  const notRun = correctedCallNotRunOf(journal, result.status, maySee);
  if (notRun) {
    journal.callOff();
    return withNote(withCallsNow(ended, effects), notRun);
  }
  const unfinished = unfinishedCallsOf(journal, maySee);
  if (saysOfCalls(result, effects)) return withCallsNow(result, effects, unfinished);
  if (!unapproved || result.status !== 'denied') return withUnfinishedCalls(result, unfinished);
  const ran = alreadyRanIn([...journal.entriesSoFar(), ...(journal.replay?.callsNotMade ?? [])]);
  if (!ran && !unfinished) return result;
  const reason = `${result.reason}. ${ran ? `${ran}; send` : 'Send'} only the calls that did not run, in a new script`;
  return withUnfinishedCalls({ ...result, reason }, unfinished);
}

/** The approval a stopped run waits for: the one its result names, from its budgets or its review. */
function pendingApprovalOf({ result, review, budgets }: ReviewedAttempt): PendingApproval | undefined {
  const approvalId = result.status === 'needs_approval' ? result.approval?.id : undefined;
  if (!approvalId) return undefined;
  const pendings = [...(budgets?.pendingApprovals ?? []), ...(review?.pendingApprovals ?? [])];
  return pendings.find((pending) => pending?.reference.id === approvalId);
}

/**
 * The code of a failed tool call, from the error's type and code. Its message is never read: a tool's own
 * `User u9 not found` is not a missing tool, and "timeout" or "validation" in a message are not those failures.
 */
function getErrorCode(error: unknown, clientError: McpError): ToolCallErrorCode {
  if (error instanceof Error && error.name === 'ZodError') {
    return TOOL_CALL_ERROR_CODES.VALIDATION;
  }
  switch (clientError.code) {
    case 'INVALID_INPUT':
      return TOOL_CALL_ERROR_CODES.VALIDATION;
    case 'TOOL_NOT_FOUND':
      return TOOL_CALL_ERROR_CODES.NOT_FOUND;
    case 'EXECUTION_TIMEOUT':
      return TOOL_CALL_ERROR_CODES.TIMEOUT;
    // A remote FrontMCP tool's limit refusal is a result with its code, without the 429 status
    case 'RATE_LIMIT_EXCEEDED':
    case 'QUOTA_EXCEEDED':
    case 'CONCURRENCY_LIMIT':
    case 'QUEUE_TIMEOUT':
      return TOOL_CALL_ERROR_CODES.RATE_LIMITED;
  }
  return clientError.statusCode === 429 ? TOOL_CALL_ERROR_CODES.RATE_LIMITED : TOOL_CALL_ERROR_CODES.EXECUTION;
}

/** The failed call as the script sees it: the message an MCP client would be told, or the code's generic one for an internal error. */
function toolCallErrorOf(thrown: unknown, toolName: string): ToolCallError {
  const error = failureOf(thrown);
  const clientError = toMcpError(error);
  const code = getErrorCode(error, clientError);
  return clientError.isPublic
    ? createPublicToolCallError(code, toolName, clientError.getPublicMessage())
    : createToolCallError(code, toolName);
}

/** The run of a script, shared by `codecall.execute` and `codecall.resume`: its review, journal, record and answer. */
export abstract class CodeCallScriptTool extends ToolContext {
  /** This call of the tool as its request makes it, and what the client's retry finds of its run. */
  protected call!: CallInRequest;

  /** How often a person gave this run each approval, by id. */
  private readonly timesApproved = new Map<string, number>();

  /** The id of this call's run: its record's, and what each call's idempotency key is derived from. */
  protected get scriptRunId(): string {
    return this.call.runId;
  }

  /** Runs `run` as the one call of the request `requestKey` names (see {@link CallInRequest.serve}). */
  protected async servedAs(
    requestKey: string,
    run: () => Promise<CodeCallExecuteResult>,
  ): Promise<CodeCallExecuteResult> {
    this.call = new CallInRequest(this, requestKey, this.logger);
    return this.call.serve(run, async (tools, runId) => {
      const refused = await toolNoLongerAllowed(this.resultsCaller(), tools);
      if (refused === undefined) return undefined;
      const reason =
        `Tool "${refused}", whose result this answer may hold, is no longer allowed for this caller. ` +
        `The script already ran, so do not send it again`;
      return { status: 'denied', reason, runId };
    });
  }

  /** This caller, for the results of calls made before: with the policy as it is for a live call of a script. */
  private resultsCaller(allowedTools?: readonly string[]): ResultsCaller {
    return {
      scope: this.scope,
      authInfo: this.authInfo,
      config: this.get(CodeCallConfig),
      access: { surface: getCallSurface() },
      allowedTools: allowedTools && new Set(allowedTools),
    };
  }

  /**
   * Resolve the server-side CodeCall policy for a tool name (GHSA-6w3j-82v5-6qrr).
   *
   * Shares its decision with discovery and with `codecall.invoke`, so the three cannot
   * diverge. A name matching no registered tool is denied rather than passed through —
   * otherwise it would skip every metadata-driven check and reach `tools:call-tool`
   * unexamined.
   */
  private checkToolPolicy(name: string, surface: string | undefined): CodeCallToolAccess<ToolEntry> {
    return checkCodeCallToolAccess<ToolEntry>(this.scope, this.get(CodeCallConfig), name, { surface });
  }

  /**
   * The request a client's retry repeats, as a link names it (see `CodeCallRunStore.link`): set by `codecall.execute`,
   * whose retry runs the script again; `codecall.resume` names its run itself.
   */
  protected runRequest?: string;

  /** Runs the script, or replays a paused run of it, keeps the run's record, paused when it stopped before a call. */
  protected async runAndKeep(input: ExecuteToolInput, resumed?: ResumedRun): Promise<CodeCallExecuteResult> {
    const { resolvedVm, trace } = this.get(CodeCallConfig).getAll();
    const scriptHash = sha256Hex(input.script);
    const runs = this.tryGet(CodeCallRunStoreToken);
    const spans = this.startRunSpans(scriptHash, resolvedVm.runtime);
    const keepResults = runs?.keepsResultsOf(this) === true;
    const toolLimits = {
      threshold: rapidEnumerationThresholdOf(resolvedVm),
      overrides: resolvedVm.rapidEnumerationOverrides,
    };
    const newJournal = (source: RunReplaySource | undefined) =>
      new RunJournal({
        keepResults,
        maxResultBytes: runs?.maxRecordBytes,
        keepValues: trace.values,
        observer: spans,
        replay: keepResults ? new RunReplay(source, toolLimits) : undefined,
      });
    const startedAt = resumed ? new Date(resumed.startedAt) : new Date();
    let attempt: ReviewedAttempt | undefined;
    let run: CodeCallRunInput | undefined;
    let runId: string | undefined;
    let keptAtPause = false;
    try {
      attempt = await this.runApproved(input, scriptHash, newJournal, resumed);
      const { journal, review, budgets } = attempt;
      const madeNoCall =
        !attempt.callsBefore && (journal.close().length === 0 || journal.replay?.divergedBeforeLiveCall === true);
      if (attempt.result.status === 'ok') this.call.used = true;
      if (resumed && madeNoCall && (await this.keptPaused(resumed))) {
        keptAtPause = true;
        const continuation = { runId: this.scriptRunId, pauseId: resumed.pause.id };
        // The next round goes on from the same pause, unless this one says otherwise
        this.call.next = continuationAt(this.scriptRunId, resumed.pause);
        if (attempt.result === CANCELLED_RESULT) throw requestCancelledError();
        if (attempt.stoppedFor !== undefined) {
          const ttlSeconds = Math.ceil((Date.parse(resumed.pause.expiresAt) - Date.now()) / 1000);
          const linked =
            runs !== undefined && ttlSeconds > 0 && (await this.linkRequest(runs, continuation, ttlSeconds));
          if (linked || this.continuationGoesOut(attempt.stoppedFor)) throw attempt.stoppedFor;
          this.call.withdrawQuestions();
          return resumeInsteadOf(attempt, this.scriptRunId, resumed.pause);
        }
        const paused = pausedAnswerOf(resumed.pause);
        return {
          ...withNextStep(attempt.result, { runId: this.scriptRunId, paused }),
          runId: this.scriptRunId,
          paused,
        };
      }
      const runOf = (answer: CodeCallExecuteResult): CodeCallRunInput => ({
        scriptHash,
        status: answer.status,
        startedAt: startedAt.toISOString(),
        endedAt: new Date().toISOString(),
        runId: this.scriptRunId,
        reviewDecision: review || budgets ? reviewDecisionOf(answer) : null,
        ...(answer.status === 'ok' && { resultBytes: jsonBytes(answer.result) }),
        journal: journalMetadataOf(journal.close()),
      });
      if (attempt.result === CANCELLED_RESULT) {
        run = { ...runOf(attempt.result), status: 'cancelled' };
        runId = runs ? await this.keepRun(runs, run, undefined, !resumed) : undefined;
        throw requestCancelledError();
      }
      const stoppedForClient = attempt.stoppedFor !== undefined;
      if (attempt.stoppedFor !== undefined) {
        const unkept = attempt.askedClient || (await this.call.mayAsk()) ? undefined : unwaitedStopOf(attempt, UNKEPT);
        const paused =
          unkept === undefined && runs
            ? this.pausedForClientOf(runs, runOf(attempt.result), attempt, input, resumed?.source)
            : undefined;
        if (runs && paused) {
          run = paused.run;
          runId = await this.keepRun(runs, paused.run, paused.ttlSeconds, !resumed);
          const pause = paused.run.pause;
          if (runId && pause) {
            const continuation = { runId, pauseId: pause.id };
            if (
              (await this.linkRequest(runs, continuation, paused.ttlSeconds)) ||
              this.continuationGoesOut(attempt.stoppedFor)
            ) {
              this.call.next = continuationAt(runId, pause);
              throw attempt.stoppedFor;
            }
            this.call.used = true;
            this.call.withdrawQuestions();
            return resumeInsteadOf(attempt, runId, pause);
          }
        }
        // The retry would run the script from its start, with its own arguments
        const isCorrected = resumed?.source.sentArguments !== undefined;
        const instead =
          unkept ??
          (attempt.askedClient
            ? this.unaskedApprovalOnRetry(attempt, isCorrected)
            : unretriedStopOf(attempt, this.runRequest === undefined || isCorrected));
        if (!instead) {
          run = { ...runOf(attempt.result), stoppedForClient: true };
          runId = runs ? await this.keepRun(runs, run, undefined, !resumed) : undefined;
          throw attempt.stoppedFor;
        }
        this.call.withdrawQuestions();
        attempt = { ...attempt, result: instead, stoppedFor: undefined, unapproved: attempt.askedClient };
      }
      const { result: ended, effects } = attempt;
      const unpaused = endedResultOf(unpausedResultOf(ended, pendingApprovalOf(attempt), effects), attempt);
      const paused =
        runs && !stoppedForClient ? this.pausedRunOf(runs, runOf(ended), attempt, input, resumed?.source) : undefined;
      run = paused?.run ?? runOf(unpaused);
      runId = runs ? await this.keepRun(runs, run, paused?.ttlSeconds, !resumed) : undefined;
      const result = paused && runId ? withCallsNow(ended, effects) : unpaused;
      const traceLines = traceOf(result.status, journal, trace);
      if ((review || budgets) && 'findings' in result && result.findings) spans?.recordFindings(result.findings);
      // A call that has not ended may have acted, or still may after a script that returned
      if ((runId && run.pause) || journal.close().some(({ outcome }) => outcome === 'unfinished'))
        this.call.used = true;
      // A retry of the request, sent because another part of it asked the client for something, repeats no call
      if (effects.any()) this.call.next = { runId: this.scriptRunId, ended: true };
      const kept = keptNamesOf(journal.entriesOfRun);
      const pausedAnswer = runId && run.pause ? pausedAnswerOf(run.pause) : undefined;
      return {
        ...withNextStep(result, { runId, paused: pausedAnswer, madeNoCall: !resumed && madeNoCall }),
        ...(runId && { runId }),
        ...(pausedAnswer && { paused: pausedAnswer }),
        ...(kept.length > 0 && { kept }),
        ...(traceLines && { trace: traceLines }),
      };
    } finally {
      attempt?.journal.close();
      spans?.end(run, runId);
      if (runs && resumed?.link !== undefined && !keptAtPause) {
        const continuation = { runId: this.scriptRunId, pauseId: resumed.pause.id };
        await runs.unlink(this, resumed.link, continuation).catch(() => undefined);
      }
    }
  }

  /**
   * What a run a client signal stopped is kept as, paused so the client's retry continues it: at the call the person's
   * approval was asked for, when CodeCall asked it, else at the first call that failed with the signal.
   */
  private pausedForClientOf(
    runs: CodeCallRunStore,
    run: CodeCallRunInput,
    attempt: ReviewedAttempt,
    input: ExecuteToolInput,
    previous: RunReplaySource | undefined,
  ): PausedRun | undefined {
    if (attempt.askedClient) return this.pausedRunOf(runs, run, attempt, input, previous);
    const { journal, stoppedFor, stoppedAt } = attempt;
    if (!journal.replay || !stoppedAt) return undefined;
    const stop = { positions: stoppedAt, code: signalCodeOf(stoppedFor) };
    const { pause } = this.get(CodeCallConfig).getAll().runs;
    return this.fittingPause(runs, clientPausedRunOf(run, journal, stop, input, pause, previous), attempt);
  }

  /**
   * A run CodeCall's own question about a person's approval stopped (protocol 2026-07-28) that could not pause, when
   * the retry would repeat a call with effects, make a corrected one as the script has it (`isCorrected`), or find a
   * resumed run no longer paused: the question does not go out, and the run waits for the Approval plugin, or is denied,
   * as when no one can be asked. Undefined otherwise.
   */
  private unaskedApprovalOnRetry(attempt: ReviewedAttempt, isCorrected: boolean): CodeCallExecuteResult | undefined {
    const { result } = attempt;
    if (result.status !== 'needs_approval') return undefined;
    if (this.runRequest !== undefined && !isCorrected && !attempt.effects.any()) return undefined;
    return this.unaskedApproval(attempt, result.reason, NOT_PAUSED_REASON).result;
  }

  /**
   * Links the request this tool serves to the pause its run stopped at for the client. False when the store failed
   * (logged): the same request then cannot find the pause. A request that names its run itself needs no link.
   */
  private async linkRequest(
    runs: CodeCallRunStore,
    continuation: Required<CodeCallRunContinuation>,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (this.runRequest === undefined) return true;
    try {
      await runs.link(this, this.runRequest, continuation, ttlSeconds);
      return true;
    } catch (error: unknown) {
      this.logger?.warn('codecall: could not link the request to its paused run', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Whether `signal` goes out with the run's continuation in a verified `requestState` the client's retry echoes. */
  private continuationGoesOut(signal: unknown): boolean {
    const exchange = this.inputExchange();
    return exchange?.carry !== undefined && exchange.requestState !== undefined && isInputRequired(failureOf(signal));
  }

  /** Whether the client's retry carries the continuations of its request's runs, so a call without one paused none. */
  protected carriesRuns(): boolean {
    return this.inputExchange()?.carried?.(CARRIES_RUNS) !== undefined;
  }

  /** Whether this request repeats an earlier one, of which its `requestState` tells nothing that is verified. */
  protected isUnverifiedRetry(): boolean {
    return this.inputExchange()?.unverifiedRetry === true;
  }

  /** The request's MRTR exchange (protocol 2026-07-28), which carries values to the client's retry. */
  private inputExchange(): CarryingExchange | undefined {
    return carryingExchangeOf(this.tryGetContext());
  }

  /**
   * Continues a paused run, once: claims its pause (one request wins, on any instance sharing the store), runs its
   * script again with the calls before the paused one answered from its journal, and runs the paused call live, with
   * the corrected arguments its pause keeps, which this request just gave it when `isCorrected`. The caller must own
   * the run and may still call every tool whose result it replays; the run's own checks and review apply to the rest. A
   * run they refuse stays paused, and the answer says so; so does one whose call has, or may have, other arguments by
   * now than when the client was asked what this request answers. `link` is the request linked to the pause, which
   * stays linked while the run is continued, so the same request meanwhile is refused rather than run anew.
   */
  protected async continuePausedRun(
    run: CodeCallPausedRunRecord,
    isCorrected = false,
    link?: string,
  ): Promise<CodeCallExecuteResult> {
    const runs = this.get(CodeCallRunStoreToken);
    const { runId } = run;
    const { carried } = this.call;
    if (carried && carried.argumentsHash !== continuationAt(runId, run.pause).argumentsHash) {
      return notResumedAnswer(run, 'The call has other arguments now than in the question this request answers');
    }
    // Which arguments the question was about is not known then, and the pause may have got others since
    if (run.pause.arguments && !isCorrected && this.isUnverifiedRetry()) {
      const unknown = 'it is not known which arguments of the call its answers are about';
      return notResumedAnswer(run, `${UNVERIFIED_RETRY}, so ${unknown}`);
    }
    if (run.pause.needsReplayedCalls && !(await this.get(EnclaveService).replaysCallTimes())) {
      throw runNeedsReplayedCallsError(runId);
    }
    const correctedArguments = run.pause.arguments;
    const stillPaused = { runId, paused: pausedAnswerOf(run.pause) };
    const notResumed = ['the run was not resumed', alreadyRanIn(run.journal), CANCEL_FIRST].filter(Boolean).join('; ');
    const legacyTool = this.legacyToolNameIn(run);
    if (legacyTool) {
      return {
        status: 'denied',
        reason:
          `Tool "${legacyTool}" is named as FrontMCP 1.x named it; 2.0 names it with "." ` +
          `("${legacyTool.split(':').join('.')}"), so ${notResumed}, with the 2.0 names`,
        ...stillPaused,
      };
    }
    const refusedTool = await toolNoLongerAllowed(this.resultsCaller(run.pause.allowedTools), replayedToolsOf(run));
    if (refusedTool) {
      return {
        status: 'denied',
        reason:
          `Tool "${refusedTool}", whose result the run would replay, is no longer allowed for this caller; ` +
          notResumed,
        ...stillPaused,
      };
    }
    // The script's call passed the sequence checks with its own arguments; the corrected ones are judged here
    const argumentsRefusal = correctedArguments && argumentsRefusalOf(run.pause.call.tool, correctedArguments);
    if (argumentsRefusal) {
      const how = `send other arguments with codecall.resume, and "position": ${run.pause.call.position}`;
      const reason = `${argumentsRefusal}; the run was not resumed: ${how}`;
      return { status: 'denied', reason, ...stillPaused };
    }
    const correctionRefused = await this.reviewCorrection(run);
    if (correctionRefused) return { ...correctionRefused, ...stillPaused };
    this.call.checkAnswerIsKept();
    const runMs = this.get(CodeCallConfig).getAll().resolvedVm.timeoutMs;
    const claim = await claimPausedRun(runs, run, this, runMs);
    const { keepPaused, ttlSeconds } = claim;
    // Another resume corrected the call since: this one was judged without those arguments
    if (argumentsHashOf(claim.run.pause.arguments) !== argumentsHashOf(correctedArguments)) {
      const isPaused = await keepPaused().catch(() => false);
      if (!isPaused) throw runNotPausedError(runId, 'being resumed with other arguments');
      return notResumedAnswer(claim.run, 'Another codecall.resume gave the call other arguments meanwhile');
    }
    if (link !== undefined) await this.keepLinkedWhileResumed(runs, link, run, keepPaused, ttlSeconds);
    if (!this.call.resume(runId, replayedToolsOf(run))) {
      await keepPaused().catch(() => false);
      throw requestAnsweredError();
    }
    const { pause, journal, clock, random, outputs, startedAt } = claim.run;
    const pending = { call: pause.call, arguments: correctedArguments };
    const source = { journal, clock, random, outputs, pending, sentArguments: sentArgumentsOf(pause) };
    return this.runAndKeep(
      { script: pause.script, allowedTools: pause.allowedTools },
      { startedAt, source, keepPaused, pause, link },
    );
  }

  /**
   * Keeps `link` to the pause for as long as the claim on it holds, past the pause, so the same request is refused while
   * the run is continued rather than run anew. A store that fails gives the claim back, with the run kept paused.
   */
  private async keepLinkedWhileResumed(
    runs: CodeCallRunStore,
    link: string,
    run: CodeCallPausedRunRecord,
    keepPaused: () => Promise<boolean>,
    ttlSeconds: number,
  ): Promise<void> {
    try {
      await runs.link(this, link, { runId: run.runId, pauseId: run.pause.id }, ttlSeconds);
    } catch (error: unknown) {
      this.logger?.warn('codecall: could not keep the request linked to the run it continues', {
        error: error instanceof Error ? error.message : String(error),
      });
      await keepPaused().catch(() => false);
      throw runLookupFailedError();
    }
  }

  /**
   * The server's reviewers' answer to the corrected call, as the one-call script `codecall.invoke` would send: they judge
   * scripts, and the stored script does not hold these arguments. When they want a person's approval, a client that can
   * ask is asked. Nobody is asked about a call the caller may not make now: it is `denied`. Undefined when the call may
   * run: they allow it, or none are configured, or it was not corrected.
   */
  private async reviewCorrection(run: CodeCallPausedRunRecord): Promise<CodeCallReviewResult | undefined> {
    const service = this.tryGet(CodeCallReviewService);
    const { allowedTools, arguments: correctedArguments } = run.pause;
    if (!service?.hasReviewers || !correctedArguments) return undefined;
    const { tool, position } = run.pause.call;
    if (await toolNoLongerAllowed(this.resultsCaller(allowedTools), [{ tool, arguments: correctedArguments }])) {
      return {
        status: 'denied',
        reason:
          `This caller may not call "${tool}" with these arguments now; the run was not resumed: send other arguments ` +
          `with codecall.resume, and "position": ${position}, or resume it once the call is allowed; otherwise ` +
          CANCEL_FIRST,
      };
    }
    const code = invocationScriptOf(tool, correctedArguments);
    const surface = getCallSurface();
    const config = this.get(CodeCallConfig);
    const canElicit = clientCanElicit(this.scope, this.tryGetContext());
    const granted = new Set<string>();
    const decide = async () => {
      const review = await createRunReview(
        service,
        {
          scope: this.scope,
          config,
          authInfo: this.authInfo,
          judge: (name) => checkCodeCallToolAccess<ToolEntry>(this.scope, config, name, { directCall: true, surface }),
          directCall: true,
          approvalService: this.tryGet(ApprovalServiceViewToken),
          canElicit,
          granted,
          approvalLedger: this.tryGet(CodeCallApprovalLedgerToken),
          runId: run.runId,
          reviewersOnly: true,
        },
        sha256Hex(code),
      );
      const refusal = await reviewInvocation(review, code, reviewContextOf(this, surface));
      return { refusal, pending: review.pendingApproval };
    };
    const { refusal, pending } = await decide();
    if (refusal?.status !== 'needs_approval' || !pending || !canElicit) return refusal;
    const unapproved = await this.askAboutCorrection(run, pending, refusal, code);
    if (unapproved) return unapproved;
    granted.add(pending.reference.id);
    return (await decide()).refusal;
  }

  /** Asks the person to approve the corrected call, `code`: undefined once they do, else what the resume answers. */
  private async askAboutCorrection(
    run: CodeCallPausedRunRecord,
    pending: PendingApproval,
    refusal: CodeCallNeedsApprovalResult,
    code: string,
  ): Promise<CodeCallReviewResult | undefined> {
    const deniedFor = (why: string) => ({ status: 'denied' as const, reason: `${refusal.reason}; ${why}` });
    const question = approvalQuestionOf(refusal.reason, pending, { script: code });
    if (!question || !(await this.call.mayAsk())) {
      if (this.tryGet(ApprovalServiceViewToken)) return refusal;
      return deniedFor(question ? NOT_KEPT_REASON : NOT_SHOWN_REASON);
    }
    const scope = `${runScopeOf(run.runId)}/${run.pause.call.position}`;
    try {
      const answer = await untilCancelled(this.signal, () =>
        inApprovalScope(this.tryGetContext(), pending, scope, () => this.elicit(question, approvalAnswerSchema)),
      );
      if (answer.status === 'accept' && answer.content?.approve === true) return undefined;
      return deniedFor('the person did not approve it');
    } catch (error: unknown) {
      // The client's retry brings the answer, and goes on from this pause
      if (isInputRequired(error)) this.call.next = continuationAt(run.runId, run.pause);
      throw error;
    }
  }

  /**
   * A tool the run's record names by a 1.x `owner:name` that no tool answers to in 2.0: its script would call it again,
   * and find no tool. A failure the run replays from its record is left out: the script gets the recorded error, and no
   * tool is looked up. CodeCall's own `codecall:keep` and `codecall:recall` replay as their 2.0 names. TODO(3.0): remove.
   */
  private legacyToolNameIn(run: CodeCallPausedRunRecord): string | undefined {
    const looked = run.journal.filter((entry) => entry.outcome === 'success' || !isReplayable(entry));
    const named = [...looked.map((entry) => entry.tool), run.pause.call.tool];
    return named.find(
      (name) => name.includes(':') && !isBlockedSelfReference(name) && !resolveCodeCallTool(this.scope, name),
    );
  }

  /**
   * Runs the script, and each time a person approves, through elicitation, the call it stopped at, resumes it from that
   * call, replaying the attempt that stopped (or runs it again, as it began, when it could not pause there). Without
   * `review` or `budgets`, or without a client that can ask, it runs once. Nobody is asked when the answer would not let
   * the call run: after a call the run would have to make again, or when the script, run again with an answer, does not
   * make the call that one is for.
   */
  private async runApproved(
    input: ExecuteToolInput,
    scriptHash: string,
    newJournal: (source: RunReplaySource | undefined) => RunJournal,
    resumed: ResumedRun | undefined,
  ): Promise<ReviewedAttempt> {
    const reviewService = this.tryGet(CodeCallReviewService);
    const approvedByPerson = new Set(resumed?.pause.approvals);
    for (const [id, times] of Object.entries(resumed?.pause.timesApproved ?? {})) this.timesApproved.set(id, times);
    const approvesCalls = reviewService !== undefined || this.tryGet(CodeCallBudgetStoreToken) !== undefined;
    const canElicit = approvesCalls && clientCanElicit(this.scope, this.tryGetContext());
    let replayed = resumed?.source;
    let callsBefore = 0;
    // The calls a person answered about, in the round before this one and in this request
    const answered = new Set(this.call.answered === undefined ? [] : [this.call.answered]);
    let attempt: ReviewedAttempt = await this.attemptRun(
      input,
      scriptHash,
      newJournal(replayed),
      reviewService,
      approvedByPerson,
      canElicit,
    );
    for (let asked = 0; canElicit && asked < MAX_APPROVALS_ASKED; asked++) {
      const pending = pendingApprovalOf(attempt);
      if (attempt.result.status !== 'needs_approval' || !pending) break;
      const { reason } = attempt.result;
      const approvalId = pending.reference.id;
      const timesApproved = this.timesApproved.get(approvalId) ?? 0;
      const subject = this.approvalSubjectOf(pending, input.script);
      const question = approvalQuestionOf(reason, pending, subject);
      if (!question) {
        return this.unaskedApproval(attempt, reason, pending.call && !subject.tool ? TOOL_GONE_REASON : undefined);
      }
      const next = retrySourceOf(attempt.result.status, attempt.journal, replayed);
      const isRetried = this.inputExchange() !== undefined;
      // On 2026-07-28 the retry runs the script again, and it can pause once a call that was too slow ends in time
      const mayPause = isRetried && pendingCallOf(attempt.result.status, attempt.journal, { onceSettled: true });
      if (!next && !mayPause) {
        if (!isRetried && attempt.effects.any()) break;
        return this.unaskedApproval(attempt, reason, NOT_PAUSED_REASON);
      }
      const { stoppedAt, isAnotherCall: isOther } = stoppedCallOf(attempt.journal, pending, answered);
      // A run that can pause here keeps its calls as they are, so the answer reaches this one
      const isAnotherCall = isOther && pendingCallOf(attempt.result.status, attempt.journal) === undefined;
      if (isAnotherCall && !isRetried) return this.unaskedApproval(attempt, reason, ANOTHER_CALL_REASON);
      if (!(await this.call.mayAsk())) {
        if (!resumed && !attempt.effects.any()) throw keptAnswersLimitError();
        return this.unaskedApproval(attempt, reason, NOT_KEPT_REASON);
      }
      let answer: Awaited<ReturnType<typeof this.elicit<typeof approvalAnswerSchema>>>;
      try {
        answer = await untilCancelled(this.signal, () =>
          inApprovalScope(
            this.tryGetContext(),
            pending,
            stoppedScopeOf(this.scriptRunId, attempt.journal, timesApproved),
            () => this.elicit(question, approvalAnswerSchema),
          ),
        );
      } catch (error: unknown) {
        if (this.signal?.aborted) return { ...attempt, result: CANCELLED_RESULT };
        if (!isInputRequired(error)) throw error;
        // Only now is it known that none of the answers the retry came with is for this call
        if (isAnotherCall) {
          this.call.withdrawQuestions();
          return this.unaskedApproval(attempt, reason, ANOTHER_CALL_REASON);
        }
        this.call.asked = stoppedAt;
        return { ...attempt, stoppedFor: error, askedClient: true };
      }
      if (answer.status !== 'accept' || answer.content?.approve !== true) {
        return unapprovedAttemptOf(attempt, reason, 'the person did not approve it');
      }
      approvedByPerson.add(approvalId);
      this.timesApproved.set(approvalId, timesApproved + 1);
      if (!next) return this.unaskedApproval(attempt, reason, NOT_SETTLED_REASON);
      if (stoppedAt !== undefined) answered.add(stoppedAt);
      replayed = next.source;
      for (const id of unspentApprovalsOf(attempt.approvals, replayed?.journal)) approvedByPerson.add(id);
      callsBefore += attempt.journal.close().length;
      const retried = await this.attemptRun(
        input,
        scriptHash,
        newJournal(replayed),
        reviewService,
        approvedByPerson,
        canElicit,
      );
      attempt = { ...retried, callsBefore };
    }
    return attempt;
  }

  /** What a question about `pending` shows: the call's tool as the server resolves it, and the script. */
  private approvalSubjectOf(pending: PendingApproval, script: string): ApprovalSubject {
    const access = pending.call && this.checkToolPolicy(pending.call.toolName, getCallSurface());
    if (!access?.allowed || access.entry.fullName !== pending.call?.fullName) return { script };
    return {
      script,
      tool: { name: callNamesOf(this.scope)(access.entry), inputSchema: access.entry.getInputJsonSchema?.() ?? null },
    };
  }

  /** A stopped run nobody can be asked about: it waits for the Approval plugin where that is installed, else `denied`. */
  private unaskedApproval(attempt: ReviewedAttempt, reason: string, unasked = NOT_SHOWN_REASON): ReviewedAttempt {
    if (this.tryGet(ApprovalServiceViewToken)) return attempt;
    return unapprovedAttemptOf(attempt, reason, unasked);
  }

  private async attemptRun(
    input: ExecuteToolInput,
    scriptHash: string,
    journal: RunJournal,
    reviewService: CodeCallReviewService | undefined,
    approvedByPerson: Set<string>,
    canElicit: boolean,
  ): Promise<ReviewedAttempt> {
    this.inputExchange()?.restartCalls?.(`${runScopeOf(this.scriptRunId)}/`);
    const surface = getCallSurface();
    const judge = judgeEachCallOnce((name) => this.checkToolPolicy(name, surface));
    const spentAt = new Map<number, string>();
    const caller: RunReviewCaller = {
      scope: this.scope,
      config: this.get(CodeCallConfig),
      authInfo: this.authInfo,
      judge,
      allowedTools: input.allowedTools ? new Set(input.allowedTools) : undefined,
      approvalService: this.tryGet(ApprovalServiceViewToken),
      canElicit,
      granted: approvedByPerson,
      onApproved: () => (this.call.approved = true),
      onSpent: (id, callIndex) => void spentAt.set(callIndex, id),
      approvalLedger: this.tryGet(CodeCallApprovalLedgerToken),
      runId: this.scriptRunId,
      journal,
      canPause: () => pausableSoFar(journal),
    };
    const effects = new EffectsOfRun(effectsSoFarOf(caller));
    const review = reviewService ? await createRunReview(reviewService, caller, scriptHash, effects) : undefined;
    const approval = {
      approvals: approvalsOf(caller, scriptHash, reviewService),
      grantedByPerson: approvedByPerson,
      onApproved: caller.onApproved,
      canApprove: caller.approvalService !== undefined || canElicit,
      effects,
      canPause: (callIndex?: number) => pausableSoFar(journal, callIndex),
      onApprovedCall: (callIndex: number) => journal.markApproved(callIndex),
      toolOf: ({ toolName, callIndex }: BudgetCall) => {
        const access = judge(toolName, callIndex);
        return access.allowed && (caller.allowedTools?.has(toolName) ?? true) ? access.entry.fullName : undefined;
      },
      runsFor: async ({ toolName, callIndex, args }: BudgetCall) => {
        const access = judge(toolName, callIndex);
        return access.allowed && !(await isOutOfReach(this.scope, this.authInfo, access.entry, args ?? {}));
      },
    };
    const budgets = budgetMeterOf(this.tryGet(CodeCallBudgetStoreToken), this, approval, this.logger);
    const effectsBesides = (positions?: ReadonlySet<number>, entered?: ReadonlySet<number>) =>
      effectsBesidesOf(caller, positions, entered);
    // `getTool` answers synchronously, so the tools withheld from the caller are judged now.
    const withheld = await toolsWithheldFromCaller(this.scope, this.authInfo);
    const maySee = (toolName: string) => {
      const access = this.checkToolPolicy(toolName, surface);
      return access.allowed && !withheld.has(access.entry.fullName);
    };
    const approvals = { granted: approvedByPerson, spentAt };
    const attempt = { journal, review, budgets, approvals, effects, maySee, effectsBesides };
    try {
      return { ...attempt, result: await this.runScript(input, journal, judge, withheld, review, budgets) };
    } catch (error: unknown) {
      if (!(error instanceof RunStoppedForClient)) throw error;
      const { signal, positions, signalAt, entered } = error;
      const stopped = { stoppedFor: signal, stoppedAt: positions, signalAt, enteredAt: entered };
      return { ...attempt, result: error.result, ...stopped };
    }
  }

  /** The run's spans while observability traces requests, else none. */
  private startRunSpans(scriptHash: string, runtime: string): RunSpans | undefined {
    const telemetry = this.tryGet(RunTelemetryToken);
    if (!telemetry) return undefined;
    const runSpan = telemetry.startSpan('codecall run', {
      'codecall.script.hash': scriptHash,
      'codecall.vm.runtime': runtime,
    });
    return new RunSpans(runSpan);
  }

  /**
   * The input scope of a call of the script: the run and the call's position. A script that runs again from its start
   * may make its calls in another order, so a call that asked before keeps the position it asked at, and another call
   * that comes there gets one of its own. A call with corrected arguments has their hash in it too: it may get others
   * before it runs, and the client's answers are about those the tool asked with, whatever the retry says of them.
   */
  private inputScopeOf(name: string, args: unknown, place: number | undefined, journal: RunJournal): string {
    const prefix = `${runScopeOf(this.scriptRunId)}/`;
    const since = journal.replay?.firstLiveCall;
    const scope = this.inputExchange()?.callScope?.({ prefix, name, args, place, since, exact: true });
    const own = scope ?? `${prefix}${place ?? 'call'}`;
    const isCorrected = place !== undefined && journal.replay?.isCorrected(place - 1);
    return isCorrected ? `${own}/${argumentsHashOf(args)}` : own;
  }

  /** `keep` and `recall` for this caller, while `keep.enabled` is true. */
  private keptValueCalls(): KeptValueCalls | undefined {
    const { sidecar } = this.get(CodeCallConfig).getAll();
    return this.tryGet(KeptValueStoreToken)?.callsFor(this, {
      referenceThreshold: sidecar.enabled ? extractionThresholdOf(sidecar) : undefined,
      logger: this.logger,
    });
  }

  /** The run saved `paused`, when it stopped before a call it can resume at and its record fits whole. */
  private pausedRunOf(
    runs: CodeCallRunStore,
    run: CodeCallRunInput,
    attempt: ReviewedAttempt,
    input: ExecuteToolInput,
    previous: RunReplaySource | undefined,
  ): PausedRun | undefined {
    const { journal, result } = attempt;
    if (!journal.replay) return undefined;
    const { pause } = this.get(CodeCallConfig).getAll().runs;
    return this.fittingPause(runs, pausedRunOf(run, result.status, journal, input, pause, previous), attempt);
  }

  /** `paused` with the approvals the resumed run has, when its record fits whole. */
  private fittingPause(
    runs: CodeCallRunStore,
    paused: PausedRun | undefined,
    { approvals }: ReviewedAttempt,
  ): PausedRun | undefined {
    const pause = paused?.run.pause;
    const unspent = unspentApprovalsOf(approvals, paused?.run.journal);
    if (pause && unspent.length > 0) pause.approvals = unspent;
    if (pause && this.timesApproved.size > 0) pause.timesApproved = Object.fromEntries(this.timesApproved);
    return paused && runs.fitsWhole(this, paused.run) ? paused : undefined;
  }

  /** Whether a resumed run that ended before any call was kept paused again; a store that fails is logged. */
  private async keptPaused(resumed: ResumedRun): Promise<boolean> {
    try {
      return await resumed.keepPaused();
    } catch (error: unknown) {
      this.logger?.warn('codecall: could not keep the run paused', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Keeps the run's record for its owner; a store that fails is logged, and the result goes out without a run id. */
  private async keepRun(
    runs: CodeCallRunStore,
    run: CodeCallRunInput,
    ttlSeconds: number | undefined,
    newRun: boolean,
  ): Promise<string | undefined> {
    try {
      return await runs.keep(this, run, ttlSeconds, { newRun });
    } catch (error: unknown) {
      this.logger?.warn('codecall: could not keep the run record', {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private async runScript(
    input: ExecuteToolInput,
    journal: RunJournal,
    judge: JudgeTool<ToolEntry>,
    withheld: ReadonlySet<string>,
    review?: RunReview,
    budgets?: BudgetMeter,
  ): Promise<CodeCallExecuteResult> {
    const { script, allowedTools } = input;
    // Aborted when the client cancels the call of this tool, or its retry is to make the call again: the calls it makes
    // stop with it
    const { abandoned } = this.call;
    const signal = this.signal && abandoned ? AbortSignal.any([this.signal, abandoned]) : (this.signal ?? abandoned);

    // The script acts for the client that called this tool, so every tool it reaches is judged,
    // and run, for that call's surface. Read now: the script's callbacks run later.
    const callerSurface = getCallSurface();

    // `tryGet`, not `get`: audit must never be load-bearing. An unregistered service leaves the
    // execution path untouched rather than failing the call.
    const audit = this.tryGet(AuditLoggerService);
    const executionId = audit ? audit.generateExecutionId() : '';

    // Every tool call a script makes happens at depth 1. A script cannot re-enter CodeCall:
    // `assertNotSelfReference` and the policy's `codecall:` denial both refuse it, and the
    // namespaced bindings delegate to this same closure rather than nesting.
    const callDepth = 1;
    let toolCallCount = 0;
    // A signal the client or the user must handle (input required, credentials, a missing capability, ...) that a
    // call failed with. It stops the run, whatever the script catches; the run is kept, and this tool fails with the
    // signal unwrapped, as `this.callTool()` passes it through, so the client still sees it. `positions` are the
    // calls that failed with a signal themselves.
    let stoppedFor:
      | {
          signal: unknown;
          error: ToolCallError;
          positions: Set<number>;
          signalAt: number | undefined;
          entered: Set<number>;
        }
      | undefined;
    const stopSoFar = () => stoppedFor;
    // A call the stop kept from its tool never ran, and a call that failed with a signal did not finish: a retry or a
    // resume runs it again rather than answering it from the record
    const markStopped = (call: ScriptToolCall | undefined): void => {
      if (call) journal.markMoot(call.callIndex + 1);
    };

    // Set up the VM environment with tool integration
    const allowedToolSet = allowedTools ? new Set(allowedTools) : null;
    const callNameOf = callNamesOf(this.scope);

    const environment: CodeCallVmEnvironment = {
      callTool: async <TInput, TResult>(
        name: string,
        toolInput: TInput,
        options?: CallToolOptions,
        call?: ScriptToolCall,
      ): Promise<TResult | ToolCallResult<TResult>> => {
        const throwOnError = options?.throwOnError !== false; // Default: true

        // The run waits for the client: no further call reaches a tool
        if (stoppedFor !== undefined) {
          markStopped(call);
          const error = markToolReached(markClientStop(toolCallErrorOf(stoppedFor.signal, name)), false);
          if (throwOnError) throw error;
          return { success: false, error };
        }

        // ============================================================
        // SECURITY LAYER 1: Self-reference blocking (FIRST CHECK)
        // This MUST be the first check - no exceptions, no try/catch
        // ============================================================
        // Audited before the assert, not around it: the guard below is deliberately outside any
        // try/catch and must stay that way.
        if (isBlockedSelfReference(name)) {
          audit?.logSecuritySelfReference(executionId, name);
        }
        assertNotSelfReference(name);

        // ============================================================
        // SECURITY LAYER 2: Server-side access policy (GHSA-6w3j-82v5-6qrr)
        //
        // This is the authorization boundary. It must run here and not only in
        // discovery: a script names a tool as a bare string, so a tool merely
        // hidden from search results is still reachable by name.
        // ============================================================
        const decision = judge(name, call?.callIndex);
        if (!decision.allowed) {
          audit?.logSecurityAccessDenied(executionId, name, decision.reason);
          const error = createToolCallError(TOOL_CALL_ERROR_CODES.ACCESS_DENIED, name, decision.reason);
          if (throwOnError) {
            throw error;
          }
          return { success: false, error };
        }

        // ============================================================
        // SECURITY LAYER 3: Caller-supplied allow-list — NARROWING ONLY
        //
        // `allowedTools` comes from the same request as the script, so it can
        // only ever tighten what the server already permits. It is applied
        // after the policy above, never instead of it.
        // ============================================================
        if (allowedToolSet && !allowedToolSet.has(name)) {
          audit?.logSecurityAccessDenied(executionId, name, 'not in the caller-supplied allowedTools list');
          const error = createToolCallError(TOOL_CALL_ERROR_CODES.ACCESS_DENIED, name);
          if (throwOnError) {
            throw error;
          }
          return { success: false, error };
        }

        const hiding = await hidingFromCaller(this, decision.entry, toolInput as Record<string, unknown> | undefined);
        if (hiding !== undefined) {
          audit?.logSecurityAccessDenied(executionId, name, hiding);
          const error = createToolCallError(TOOL_CALL_ERROR_CODES.ACCESS_DENIED, name);
          if (throwOnError) throw error;
          return { success: false, error };
        }

        // ============================================================
        // Tool execution through the proper flow system
        // This ensures hooks, validation, quota, and all middleware run
        // ============================================================
        toolCallCount += 1;
        const reached = reachedToolOf(name, decision.entry, toolInput);
        if (call) journal.reaches(call.callIndex, reached);
        audit?.logToolCallStart(executionId, name, callDepth);
        const toolCallStartedAt = Date.now();
        const budgetedCall = budgets?.startCall({ toolName: name, args: toolInput, callIndex: call?.callIndex });
        const hasEffects = !isReadOnly(decision.entry);
        let failedInputValidation = (): boolean => false;
        let enteredTool = false;
        // Set once the call has a result: what it says is the tool's answer, an error result and its code included
        let hasAnswered = false;

        try {
          // Build MCP-compatible CallToolRequest, naming the entry the policy judged, not the script's spelling of it
          const request = {
            method: 'tools/call' as const,
            params: {
              name: callNameOf(decision.entry),
              arguments: toolInput as Record<string, unknown>,
            },
          };

          // Build context with auth info and the caller's surface, marked as CodeCall's own call,
          // which may reach a tool CodeCall hides from a client's direct tools/call, and with its idempotency key
          const ctx = withCallIdempotencyKey(
            asCodeCallDispatch(
              {
                authInfo: this.authInfo,
                surface: callerSurface,
                ...(signal && { signal }),
                ...budgetedCall?.dispatch,
                // The call flow calls this right before the tool's execute(): from here on the tool may have acted.
                beforeExecute: async () => {
                  if (review?.reachedNoTool(call?.callIndex)) throw new ToolNotFoundError(name);
                  if (journal.isCalledOff(call?.callIndex)) throw new ExecutionEndedError(`tool "${name}"`);
                  if (stoppedFor === undefined) await budgetedCall?.dispatch.beforeExecute();
                  if (signal?.aborted) {
                    await budgetedCall?.cancel();
                    throw requestCancelledError();
                  }
                  // Another call stopped the run while this one waited in its flow: it fails as the entry check fails
                  if (stoppedFor !== undefined) {
                    await budgetedCall?.cancel();
                    markStopped(call);
                    throw stoppedFor.signal;
                  }
                  // The run may have ended while the call waited for its budget
                  if (!journal.mayEnterTool(call?.callIndex)) {
                    await budgetedCall?.cancel();
                    throw new ExecutionEndedError(`tool "${name}"`);
                  }
                  // The run ended before this call got here, and its request can be sent again
                  if (!this.call.reachesTool(reached, hasEffects)) {
                    await budgetedCall?.cancel();
                    throw requestCancelledError();
                  }
                  enteredTool = true;
                },
              },
              {
                name: request.params.name,
                isJudged: (found) =>
                  isJudgedTool(this.scope, this.get(CodeCallConfig), decision, found, { surface: callerSurface }),
                logger: this.logger,
              },
            ),
            this.scriptRunId,
            call,
          );
          failedInputValidation = trackCallStage(ctx);

          // Execute through the flow system - this runs all stages:
          // PRE: parseInput → findTool → createToolCallContext → acquireQuota → acquireSemaphore
          // EXECUTE: validateInput → execute → validateOutput
          // FINALIZE: releaseSemaphore → releaseQuota → finalize
          // Each call asks the client for input under keys of its own: the run and the call's position
          const runFlow = () => this.scope.runFlow('tools:call-tool', { request, ctx });
          const place = call && call.callIndex + 1;
          const mcpResult = await runInInputScope(this.inputScopeOf(name, toolInput, place, journal), runFlow);
          await budgetedCall?.end();

          if (!mcpResult) {
            audit?.logToolCallFailure(
              executionId,
              name,
              callDepth,
              Date.now() - toolCallStartedAt,
              TOOL_CALL_ERROR_CODES.EXECUTION,
            );
            const error = createToolCallError(TOOL_CALL_ERROR_CODES.EXECUTION, name, 'Flow returned no result');
            if (throwOnError) {
              throw error;
            }
            return { success: false, error };
          }

          // Extract the actual result from MCP CallToolResult format
          hasAnswered = true;
          const result = extractResultFromCallToolResult(mcpResult);

          audit?.logToolCallSuccess(executionId, name, callDepth, Date.now() - toolCallStartedAt);

          // Success path
          if (throwOnError) {
            return result as TResult;
          }
          return { success: true, data: result as TResult };
        } catch (error: unknown) {
          await budgetedCall?.end();
          // ============================================================
          // Error sanitization - NEVER expose internal details
          // ============================================================

          const failure = failureOf(error);
          const sanitizedError = toolCallErrorOf(failure, name);
          // Only an error the flow failed with is a signal
          if (!hasAnswered && passesThroughCallTool(failure) && failure !== stopSoFar()?.signal) {
            const position = call && call.callIndex + 1;
            const stop = stopSoFar() ?? {
              signal: failure,
              error: sanitizedError,
              positions: new Set<number>(),
              signalAt: position,
              entered: new Set<number>(),
            };
            stoppedFor = stop;
            if (position !== undefined) stop.positions.add(position);
            if (position !== undefined && enteredTool) stop.entered.add(position);
            markStopped(call);
            // The call did not finish: what admitting it took goes back, and its retry is admitted again
            await budgetedCall?.cancel();
          }
          if (stopSoFar() !== undefined) markClientStop(sanitizedError);
          if (failedInputValidation() || budgetedCall?.refusal) markRefusedBeforeTool(sanitizedError);
          // An idempotent tool may have run for this call before, and what it answered then is not known here
          if (enteredTool || !decision.entry.metadata.idempotent) markToolReached(sanitizedError, enteredTool);

          audit?.logToolCallFailure(executionId, name, callDepth, Date.now() - toolCallStartedAt, sanitizedError.code);

          if (throwOnError) {
            // Throw sanitized error (no stack trace, no internal details)
            throw sanitizedError;
          }
          return { success: false, error: sanitizedError };
        }
      },

      getTool: (name: string) => {
        try {
          // Introspection follows the same visibility rules as callTool: CodeCall's own tools
          // are never described, and a script that declared a whitelist only sees those tools.
          if (isBlockedSelfReference(name)) {
            audit?.logSecuritySelfReference(executionId, name);
            return undefined;
          }
          // A tool the policy withholds must not leak its description or schemas either
          // (GHSA-6w3j-82v5-6qrr) — describe is a discovery surface like search.
          // Denials are audited here too: a script sweeping getTool across many names is
          // reconnaissance, and it is the one place that pattern is visible.
          const introspectionAccess = judge(name);
          if (!introspectionAccess.allowed) {
            audit?.logSecurityAccessDenied(executionId, name, introspectionAccess.reason);
            return undefined;
          }
          if (allowedToolSet && !allowedToolSet.has(name)) return undefined;

          // Describe the entry the policy judged, resolved as `callTool` would resolve it.
          const tool = introspectionAccess.entry;
          if (withheld.has(tool.fullName)) {
            audit?.logSecurityAccessDenied(
              executionId,
              name,
              "withheld by the tool's authorities, its enabled or a plugin",
            );
            return undefined;
          }

          return toPlainJson<CodeCallToolDescription>({
            name: callNameOf(tool),
            description: tool.metadata?.description,
            inputSchema: tool.getInputJsonSchema?.() ?? null,
            outputSchema: tool.getOutputJsonSchema?.() ?? null,
          });
        } catch {
          return undefined;
        }
      },

      mcpLog: (level: 'debug' | 'info' | 'warn' | 'error', message: string, metadata?: Record<string, unknown>) => {
        // A script's message stays on one line of the server's log.
        this.logger?.[level](escapeControlCharacters(String(message)), metadata);
      },

      mcpNotify: (event: string, payload: Record<string, unknown>) => {
        // Send notifications through FrontMCP notification system if available
        this.logger?.debug('Notification sent', { event, payload });
      },

      keptValues: this.keptValueCalls(),
    };

    // Build namespaced bindings for AgentScript ergonomics. Tools named
    // `${ns}.${method}` become `await ns.method(args)` instead of
    // `await callTool('ns.method', args)`. The sandbox builds them (`toolNamespaces`): a method
    // call is exactly a `callTool()` inside the sandbox, so it passes the enclave's call cap,
    // rate limit and sequence checks, then this same `callTool` closure above, and returns the
    // same `{ throwOnError: false }` results. Only tools the policy allows and the caller is offered
    // get a binding, so the bindings do not enumerate withheld tool names.
    try {
      const policyConfig = readCodeCallPolicyConfig(this.get(CodeCallConfig));
      const callableTools = this.scope.tools
        .getTools(true)
        .filter(
          (tool) =>
            checkCodeCallToolPolicy(toCodeCallPolicyTool(tool, undefined, this.scope), policyConfig).allowed &&
            isOfferedToCaller(tool.metadata?.availableWhen, callerSurface) &&
            !withheld.has(tool.fullName),
        );
      const { namespaces, skipped } = buildToolNamespaces(callableTools);
      environment.toolNamespaces = namespaces;
      if (skipped.length > 0) {
        this.logger?.debug?.('codecall: tools skipped during namespace generation', {
          count: skipped.length,
          // Cap the debug payload so a huge skip list doesn't bloat logs.
          sample: skipped.slice(0, 25),
        });
      }
    } catch (error: unknown) {
      // Namespace building is best-effort — failures must not break execution.
      // Backward compat is preserved because callTool() always works.
      this.logger?.warn?.('codecall: failed to build tool namespaces', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Get the enclave service and config
    const enclaveService = this.get(EnclaveService);
    const config = this.get(CodeCallConfig);

    // Our own clock. `mapEnclaveResult` drops `stats` on two of its four branches, and the
    // tool-error branch is reachable WITH `timedOut: true` -- so the enclave's own duration is
    // undefined on precisely the timeout case this needs to report.
    const startedAt = Date.now();
    const elapsed = (reported?: number): number => reported ?? Date.now() - startedAt;

    audit?.logExecutionStart(executionId, script);

    const hooks = withBudgets(review?.hooks, budgets);

    try {
      const executionResult = await enclaveService.execute(
        script,
        environment,
        journal,
        hooks && { hooks, context: reviewContextOf(this, callerSurface) },
        signal,
      );
      // Only a script that returned leaves the calls it did not wait for on their way to their tools
      const calledOff = executionResult.success ? 0 : journal.callOff();
      const durationMs = elapsed(executionResult.stats?.duration);
      if (executionResult.cancelled) {
        audit?.logExecutionFailure(executionId, script, durationMs, 'cancelled');
        return CANCELLED_RESULT;
      }
      if (stoppedFor !== undefined) {
        audit?.logExecutionFailure(executionId, script, durationMs, 'stopped for the client');
        throw stoppedFor.signal;
      }

      const reviewOutcome =
        executionResult.review && executionResult.error?.code !== RUN_DIVERGED
          ? reviewOutcomeOf(executionResult.review.decisions, executionResult.error)
          : undefined;
      if (reviewOutcome) {
        audit?.logExecutionFailure(executionId, script, durationMs, `review: ${reviewOutcome.status}`);
        const pending =
          budgets?.pendingApprovalAt(reviewOutcome.callIndex) ?? review?.pendingApprovalAt(reviewOutcome.callIndex);
        return reviewResultOf(reviewOutcome, pending, journal.replay?.replaysRun);
      }

      // Map execution result to CodeCall result
      if (executionResult.timedOut) {
        audit?.logExecutionTimeout(executionId, script, durationMs);
        // A tool that was still running when the script ended may yet complete: say so, since
        // nothing rolls its effects back.
        const stillRunning = callsStillRunning((executionResult.stats?.pendingToolCalls ?? 0) - calledOff);
        return {
          status: 'timeout',
          error: {
            message: `Script execution timed out after ${config.getAll().resolvedVm.timeoutMs}ms${stillRunning}`,
          },
        };
      }

      if (!executionResult.success) {
        const error = executionResult.error!;

        // A script that doesn't parse
        if (error.code === 'SYNTAX_ERROR') {
          audit?.logExecutionFailure(executionId, script, durationMs, error.message);
          return {
            status: 'syntax_error',
            error: {
              message: toClientErrorMessage(error.message) || 'Syntax error in script',
              ...(error.location ? { location: error.location } : {}),
            },
          };
        }

        // Check if it's a validation error (from AST validation)
        if (error.code === 'VALIDATION_ERROR' || error.name === 'ValidationError') {
          audit?.logSecurityAstBlocked(executionId, error.blockedPatterns?.join(', ') ?? 'UNKNOWN', error.message);
          audit?.logExecutionFailure(executionId, script, durationMs, error.message);
          return {
            status: 'illegal_access',
            error: {
              kind: 'IllegalBuiltinAccess',
              message: error.message,
            },
          };
        }

        // A failing tool ended the script (its error uncaught or rethrown)
        if (error.toolName) {
          audit?.logExecutionFailure(executionId, script, durationMs, error.message);
          return {
            status: 'tool_error',
            error: {
              source: 'tool',
              toolName: error.toolName,
              message: toClientErrorMessage(error.message),
              code: error.code,
              // No `details`: the enclave's error data is not sanitized for clients. No `toolInput`:
              // the arguments the tool saw may hold sidecar-resolved data the script never had.
            },
          };
        }

        // Otherwise it's a runtime error. No stack trace: it names server files and
        // dependencies, in every environment.
        audit?.logExecutionFailure(executionId, script, durationMs, error.message);
        return {
          status: 'runtime_error',
          error: {
            source: 'script',
            message: toClientErrorMessage(error.message),
            name: error.name,
          },
        };
      }

      // Success!
      audit?.logExecutionSuccess(executionId, script, durationMs, toolCallCount);
      return {
        status: 'ok',
        result: executionResult.result,
        logs: executionResult.logs.length > 0 ? executionResult.logs : undefined,
      };
    } catch (error: unknown) {
      // Nor does a call get to its tool once the run stopped for the client, or the enclave failed
      journal.callOff({ evenApproved: stoppedFor !== undefined });
      if (stoppedFor !== undefined) {
        const { toolName, message, code } = stoppedFor.error;
        throw new RunStoppedForClient(
          stoppedFor.signal,
          { status: 'tool_error', error: { source: 'tool', toolName, message, code } },
          stoppedFor.positions,
          stoppedFor.signalAt,
          stoppedFor.entered,
        );
      }
      // Type-safe error handling
      const errorName = error instanceof Error ? error.name : 'Error';
      const errorMessage = error instanceof Error ? error.message : String(error);

      // The enclave threw rather than returning a result, so there is no `stats` to prefer.
      audit?.logExecutionFailure(executionId, script, elapsed(), errorMessage);
      const errorLoc = (error as { loc?: { line: number; column: number } }).loc;

      // Check for syntax errors
      if (errorName === 'SyntaxError' || errorMessage?.includes('syntax')) {
        return {
          status: 'syntax_error',
          error: {
            message: toClientErrorMessage(errorMessage) || 'Syntax error in script',
            location: errorLoc ? { line: errorLoc.line, column: errorLoc.column } : undefined,
          },
        };
      }

      // Unexpected error during execution. No stack trace, as above.
      return {
        status: 'runtime_error',
        error: {
          source: 'script',
          message: toClientErrorMessage(errorMessage) || 'An unexpected error occurred during script execution',
          name: errorName,
        },
      };
    }
  }
}

@Tool({
  name: 'codecall.execute',
  cache: {
    ttl: 0, // No caching - each execution is unique
    slideWindow: false,
  },
  codecall: {
    enabledInCodeCall: false,
    visibleInListTools: true,
  },
  description: executeToolDescription,
  inputSchema: executeToolInputSchema,
  outputSchema: executeToolOutputSchema,
})
export default class ExecuteTool extends CodeCallScriptTool {
  async execute(input: ExecuteToolInput): Promise<CodeCallExecuteResult> {
    this.runRequest = executeRequestKeyOf(input);
    return this.servedAs(this.runRequest, () => this.startOrContinue(input));
  }

  /** Starts the run of the script, or continues the one the client's retry carries, or its request is linked to. */
  private async startOrContinue(input: ExecuteToolInput): Promise<CodeCallExecuteResult> {
    const { carried } = this.call;
    if (carried?.pauseId)
      return this.continuePausedRun(await this.carriedRunOf(carried, input), false, this.runRequest);
    await this.call.start();
    // The retry of a run that another request started continues it where it paused meanwhile, else it is a new run
    const startedBefore = carried !== undefined && carried.runId !== this.call.runId;
    const linked = startedBefore || !(carried || this.carriesRuns()) ? await this.linkedRunOf(input) : undefined;
    if (linked) return this.continuePausedRun(linked, false, this.runRequest);
    // The run's tools ask under its id too, so an answer that came with its round may be what lets it go on
    if (carried && !startedBefore) {
      this.call.checkAnswerIsKept();
      this.call.approved = true;
    }
    return this.runAndKeep(input);
  }

  /**
   * The paused run a retry's verified continuation names, or the error that says why it is not run: a retry never runs
   * the script again from the start, so no call that completed runs twice.
   */
  private async carriedRunOf(
    { runId, pauseId }: CodeCallRunContinuation,
    input: ExecuteToolInput,
  ): Promise<CodeCallPausedRunRecord> {
    const runs = this.tryGet(CodeCallRunStoreToken);
    if (!runs?.keepsResultsOf(this)) throw runNotFoundError(runId);
    const run = await readPausedRun(runs, runId, this);
    if (run.pause.id !== pauseId) throw runAlreadyContinuedError(runId);
    if (!sameRequest(run, input)) throw runContinuationMismatchError(runId);
    return run;
  }

  /**
   * The paused run the same request of the caller is linked to, when its pause still waits: the retry of a client that
   * carries no continuation (protocol 2025-11-25, or a `requestState` this instance could not verify). Without a link,
   * or with one whose pause expired, the request is a new run. Its run is judged from one read of its record: a pause
   * another request continued, or a run that went on or ended, refuses this one, and a store that fails refuses it as
   * retryable, so a request never runs anew while its run may have gone on.
   */
  private async linkedRunOf(input: ExecuteToolInput): Promise<CodeCallPausedRunRecord | undefined> {
    const runs = this.tryGet(CodeCallRunStoreToken);
    if (!runs?.keepsResultsOf(this) || this.runRequest === undefined) return undefined;
    let linked: Required<CodeCallRunContinuation> | undefined;
    let record: CodeCallRunRecord | undefined;
    try {
      linked = await runs.linked(this, this.runRequest);
      record = linked && (await runs.read(linked.runId, this));
    } catch (error: unknown) {
      this.logger?.warn('codecall: could not read the run a request is linked to', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw runLookupFailedError();
    }
    if (!linked || !record) return undefined;
    const { pause } = record;
    if (record.status === 'resuming' || (record.status === 'paused' && pause?.id !== linked.pauseId)) {
      throw runAlreadyContinuedError(linked.runId);
    }
    if (record.status === 'cancelled') throw runCancelledError(linked.runId);
    if (record.status !== 'paused' || !pause) throw runNotPausedError(linked.runId, record.status);
    if (!(Date.parse(pause.expiresAt) > Date.now())) return undefined;
    const run = { ...record, pause };
    if (!sameRequest(run, input)) throw runContinuationMismatchError(linked.runId);
    return run;
  }
}

/** Whether a paused run ran the script and `allowedTools` of `input`. */
function sameRequest(run: CodeCallPausedRunRecord, input: ExecuteToolInput): boolean {
  if (run.scriptHash !== sha256Hex(input.script) || run.pause.script !== input.script) return false;
  return canonicalJson(run.pause.allowedTools ?? null) === canonicalJson(input.allowedTools ?? null);
}
