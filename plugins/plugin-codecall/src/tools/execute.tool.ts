// file: libs/plugins/src/codecall/tools/execute.tool.ts

import {
  failureOf,
  getCallSurface,
  getInputScope,
  InputRequiredSignal,
  isInputRequired,
  passesThroughCallTool,
  runInInputScope,
  toMcpError,
  Tool,
  ToolContext,
  type McpError,
  type ToolEntry,
} from '@frontmcp/sdk';
import { canonicalJson, escapeControlCharacters, randomUUID, sha256Hex } from '@frontmcp/utils';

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
  approvalAnswerSchema,
  approvalQuestionOf,
  approvalScopeOf,
  clientCanElicit,
  MAX_APPROVALS_ASKED,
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
  reviewContextOf,
  type RunReviewCaller,
} from '../review/create-run-review';
import { ApprovalServiceViewToken } from '../review/review-approvals';
import { invocationScriptOf, reviewInvocation } from '../review/review-invocation';
import { reviewDecisionOf, reviewResultOf, unpausedResultOf, type CodeCallReviewResult } from '../review/review-result';
import CodeCallReviewService from '../review/review.service';
import { reviewOutcomeOf, type PendingApproval, type RunReview } from '../review/run-review';
import { withCallIdempotencyKey, type ScriptToolCall } from '../runs/call-idempotency-key';
import { markClientStop, markReachedTool, markRefusedBeforeTool, trackCallStage } from '../runs/call-stage';
import { continuationOf, executeRequestKeyOf } from '../runs/run-continuation';
import { journalMetadataOf, jsonBytes, RunJournal } from '../runs/run-journal';
import {
  clientPausedRunOf,
  pausableSoFar,
  pausedAnswerOf,
  pausedRunOf,
  retrySourceOf,
  type PausedRun,
} from '../runs/run-pause';
import type { CodeCallPausedRunRecord, CodeCallRunInput, CodeCallRunStore } from '../runs/run-record.store';
import {
  CodeCallRunStoreToken,
  type CarriedRunContinuation,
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
  judgeEachCallOnce,
  readCodeCallPolicyConfig,
  resolveCodeCallTool,
  toCodeCallPolicyTool,
  type CodeCallToolAccess,
  type JudgeTool,
} from '../security';
import { toolsWithheldFromCaller } from '../security/codecall-discovery-authorities';
import { AuditLoggerService } from '../services/audit-logger.service';
import EnclaveService from '../services/enclave.service';
import { argumentsRefusalOf } from '../services/runtime/sequence-checks.adapter';
import { buildToolNamespaces, extractResultFromCallToolResult, toPlainJson } from '../utils';
import { toClientErrorMessage } from '../utils/client-error-message';
import { requestCancelledError, untilCancelled } from '../utils/request-cancelled';
import {
  executeToolDescription,
  executeToolInputSchema,
  executeToolOutputSchema,
  type CodeCallExecuteResult,
  type ExecuteToolInput,
} from './execute.schema';
import {
  claimPausedRun,
  readPausedRun,
  runAlreadyContinuedError,
  runAlreadyEndedError,
  runCancelledError,
  runContinuationMismatchError,
  runLookupFailedError,
  runNeedsReplayedCallsError,
  runNotFoundError,
  runNotPausedError,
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

/** The part of the request's MRTR exchange that carries a value to the client's retry in its `requestState`. */
interface CarryingExchange {
  readonly retried?: boolean;
  carried?(name: string): string | undefined;
  carry?(name: string, value: string | undefined): void;
  requestState?(): string;
}

/**
 * The prefix of the names the continuation of a run a client signal stopped is carried under in the MRTR
 * `requestState`: one name per call of a CodeCall tool in the request (see {@link CodeCallScriptTool.continuationName}).
 */
export const RUN_CONTINUATION = 'codecall.run';

/** Carried with every continuation: the retry carries the runs of its request, so a call without one paused none. */
const CARRIES_RUNS = 'codecall.runs';

/** How many calls of each CodeCall request, in each input scope, a request's MRTR exchange has seen so far. */
const callsSeen = new WeakMap<object, Map<string, number>>();

/** One run of the script, with its journal and, when they are on, its review and its budgets. */
interface ReviewedAttempt {
  result: CodeCallExecuteResult;
  journal: RunJournal;
  review?: RunReview;
  budgets?: BudgetMeter;
  /** The tools that are not read-only and reached their tool in the run, in the order they first did. */
  effectsSoFar: () => readonly string[];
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
  /**
   * The tools without `readOnlyHint` that calls other than the ones at `positions` reached in the run, with the calls at
   * `entered`, which a client signal stopped after they entered their tool.
   */
  effectsBesides: (positions?: ReadonlySet<number>, entered?: ReadonlySet<number>) => readonly string[];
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

/** The code of the signal a run stopped for. */
function signalCodeOf(signal: unknown): string {
  const { code } = failureOf(signal) as { code?: unknown };
  return typeof code === 'string' ? code : 'CLIENT_SIGNAL';
}

/**
 * A stop for the client that could not pause, when its retry could repeat a call (#1752): the retry of
 * `codecall.resume` finds the run no longer paused, and the retry of `codecall.execute` runs the script again, so a
 * call with effects besides the stopped ones would run twice. The run ends `tool_error` instead, saying to call the
 * tool on its own, and the signal does not go out. Undefined when the retry repeats no such call.
 */
function unretriedStopOf(attempt: ReviewedAttempt, resumeRequest: boolean): CodeCallExecuteResult | undefined {
  const { stoppedFor, signalAt, enteredAt, result } = attempt;
  if (stoppedFor === undefined || result.status !== 'tool_error') return undefined;
  // Only the call whose request goes out is asked again: a call beside it that asked too after it entered its tool ran
  const effects = attempt.effectsBesides(signalAt === undefined ? undefined : new Set([signalAt]), enteredAt);
  if (!resumeRequest && effects.length === 0) return undefined;
  const { toolName } = result.error;
  const needs = NEEDS_BY_CODE[signalCodeOf(stoppedFor)] ?? 'the client';
  const why = resumeRequest
    ? 'the run could not be kept paused, and a retry of codecall.resume would find it no longer paused'
    : `${effects.map((name) => `"${name}"`).join(', ')} already ran, and a retry would run the script again`;
  const message =
    `Tool "${toolName}" needs ${needs}, which this run cannot wait for: ${why}. ` +
    `Call "${toolName}" on its own with codecall.invoke, then run what is left of the script.`;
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
 * The input scope of what a run stopped for is asked in: the run and the call (or the script), apart from the requests
 * of the call's own tool, so a retry answers each question once, and two identical calls are two questions.
 */
function stoppedScopeOf(runId: string, journal: RunJournal): string {
  const stopped = journal.entriesSoFar().find((entry) => entry.decision?.decision === 'needs_approval');
  return `codecall/${runId}/${stopped?.position ?? 'script'}`;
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
  /** The id of this call's run: its record's, and what each call's idempotency key is derived from. */
  protected scriptRunId: string = randomUUID();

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
      attempt = await this.runApproved(input, scriptHash, newJournal, resumed?.source);
      const { journal, review, budgets } = attempt;
      const madeNoCall = !attempt.callsBefore && journal.close().length === 0;
      if (resumed && madeNoCall && (await this.keptPaused(resumed))) {
        keptAtPause = true;
        if (attempt.result === CANCELLED_RESULT) throw requestCancelledError();
        if (attempt.stoppedFor !== undefined) {
          const continuation = { runId: this.scriptRunId, pauseId: resumed.pause.id };
          const ttlSeconds = Math.ceil((Date.parse(resumed.pause.expiresAt) - Date.now()) / 1000);
          const linked =
            runs !== undefined && ttlSeconds > 0 && (await this.linkRequest(runs, continuation, ttlSeconds));
          if (linked || this.continuationGoesOut(attempt.stoppedFor)) {
            throw this.signalOut(attempt.stoppedFor, continuation);
          }
          return resumeInsteadOf(attempt, this.scriptRunId, resumed.pause);
        }
        return { ...attempt.result, runId: this.scriptRunId, paused: pausedAnswerOf(resumed.pause) };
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
        const paused = runs && this.pausedForClientOf(runs, runOf(attempt.result), attempt, input, resumed?.source);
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
              throw this.signalOut(attempt.stoppedFor, continuation);
            }
            return resumeInsteadOf(attempt, runId, pause);
          }
        }
        const instead = attempt.askedClient
          ? this.unaskedApprovalOnRetry(attempt)
          : unretriedStopOf(attempt, this.runRequest === undefined);
        if (!instead) {
          run = { ...runOf(attempt.result), stoppedForClient: true };
          runId = runs ? await this.keepRun(runs, run, undefined, !resumed) : undefined;
          throw this.signalOut(attempt.stoppedFor, { runId: this.scriptRunId });
        }
        attempt = { ...attempt, result: instead, stoppedFor: undefined };
      }
      const { result: ended } = attempt;
      const unpaused = unpausedResultOf(ended, pendingApprovalOf(attempt), attempt.effectsSoFar());
      const paused =
        runs && !stoppedForClient
          ? this.pausedRunOf(runs, runOf(ended), ended.status, journal, input, resumed?.source)
          : undefined;
      run = paused?.run ?? runOf(unpaused);
      runId = runs ? await this.keepRun(runs, run, paused?.ttlSeconds, !resumed) : undefined;
      const result = paused && runId ? ended : unpaused;
      const traceLines = traceOf(result.status, journal, trace);
      if ((review || budgets) && 'findings' in result && result.findings) spans?.recordFindings(result.findings);
      this.carryEnded(attempt.effectsSoFar());
      const kept = keptNamesOf(run.journal);
      const pausedAnswer = runId && run.pause && { paused: pausedAnswerOf(run.pause) };
      return {
        ...result,
        ...(runId && { runId }),
        ...pausedAnswer,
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
    const { journal, result, stoppedFor, stoppedAt } = attempt;
    if (attempt.askedClient) return this.pausedRunOf(runs, run, result.status, journal, input, previous);
    if (!journal.replay || !stoppedAt) return undefined;
    const stop = { positions: stoppedAt, code: signalCodeOf(stoppedFor) };
    const paused = clientPausedRunOf(run, journal, stop, input, this.get(CodeCallConfig).getAll().runs.pause, previous);
    return paused && runs.fitsWhole(this, paused.run) ? paused : undefined;
  }

  /**
   * A run CodeCall's own question about a person's approval stopped (protocol 2026-07-28) that could not pause, when
   * the retry would repeat a call with effects, or would find a resumed run no longer paused: the question does not go
   * out, and the run waits for the Approval plugin, or is denied, as when no one can be asked. Undefined otherwise.
   */
  private unaskedApprovalOnRetry(attempt: ReviewedAttempt): CodeCallExecuteResult | undefined {
    const { result } = attempt;
    if (result.status !== 'needs_approval') return undefined;
    if (this.runRequest !== undefined && attempt.effectsSoFar().length === 0) return undefined;
    return this.unaskedApproval(attempt, result.reason).result;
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

  /**
   * Carries that this call's run ended after calls with effects, so a retry of the request, sent because another part
   * of it asked the client for something, refuses this call rather than run those calls again.
   */
  private carryEnded(effects: readonly string[]): void {
    const exchange = this.inputExchange();
    if (!exchange?.carry || effects.length === 0) return;
    exchange.carry(this.continuationName(exchange), JSON.stringify({ runId: this.scriptRunId, ended: true }));
    exchange.carry(CARRIES_RUNS, 'true');
  }

  /** Whether `signal` goes out with the run's continuation in a verified `requestState` the client's retry echoes. */
  private continuationGoesOut(signal: unknown): boolean {
    const exchange = this.inputExchange();
    return exchange?.carry !== undefined && exchange.requestState !== undefined && isInputRequired(failureOf(signal));
  }

  /**
   * The signal that goes out to the client, carrying the run's continuation in the request's MRTR `requestState`
   * (protocol 2026-07-28), so the client's retry continues the run. A request for input is asked again with the state
   * as it is now; another signal (credentials) is answered later, with the state minted then.
   */
  private signalOut(signal: unknown, continuation: CodeCallRunContinuation): unknown {
    const exchange = this.inputExchange();
    if (!exchange?.carry) return signal;
    exchange.carry(this.continuationName(exchange), JSON.stringify(continuation));
    exchange.carry(CARRIES_RUNS, 'true');
    const failure = failureOf(signal);
    if (!isInputRequired(failure) || !exchange.requestState) return signal;
    return new InputRequiredSignal(failure.inputRequests, exchange.requestState());
  }

  /** The continuation of this call the client's retry carries in its verified MRTR `requestState`, when it carries one. */
  protected carriedContinuation(): CarriedRunContinuation | undefined {
    const exchange = this.inputExchange();
    return exchange && continuationOf(exchange.carried?.(this.continuationName(exchange)));
  }

  /** Whether the client's retry carries the continuations of its request's runs, so a call without one paused none. */
  protected carriesRuns(): boolean {
    return this.inputExchange()?.carried?.(CARRIES_RUNS) !== undefined;
  }

  /** The request this call serves, as {@link requestKeyOf} names it: where its continuation is carried. */
  protected abstract requestKey(): string;

  private carriedName?: string;

  /**
   * The name this call's continuation is carried under: its input scope, its request, and how many of the same
   * requests came before it in the request's exchange, so each of several calls in one request reads only its own.
   */
  private continuationName(exchange: CarryingExchange): string {
    if (this.carriedName !== undefined) return this.carriedName;
    const call = canonicalJson([getInputScope() ?? null, this.requestKey()]);
    const seen = callsSeen.get(exchange) ?? new Map<string, number>();
    callsSeen.set(exchange, seen);
    const place = (seen.get(call) ?? 0) + 1;
    seen.set(call, place);
    this.carriedName = `${RUN_CONTINUATION}/${sha256Hex(`${call}#${place}`)}`;
    return this.carriedName;
  }

  /** Whether this request is a client's retry of one that answered `input_required` (protocol 2026-07-28). */
  protected isInputRetry(): boolean {
    return this.inputExchange()?.retried === true || this.carriedContinuation() !== undefined;
  }

  /** The request's MRTR exchange (protocol 2026-07-28), which carries values to the client's retry. */
  private inputExchange(): CarryingExchange | undefined {
    return (
      this.tryGetContext() as { getMrtrExchange?(): CarryingExchange | undefined } | undefined
    )?.getMrtrExchange?.();
  }

  /**
   * Continues a paused run, once: claims its pause (one request wins, on any instance sharing the store), runs its
   * script again with the calls before the paused one answered from its journal, and runs the paused call live, with
   * the agent's corrected arguments when it sent them. The caller must own the run and may still call every tool whose
   * result it replays; the run's own checks and review apply to the rest. `link` is the request linked to the pause,
   * which stays linked while the run is continued, so the same request meanwhile is refused rather than run anew.
   */
  protected async continuePausedRun(
    run: CodeCallPausedRunRecord,
    sentArguments?: Record<string, unknown>,
    link?: string,
  ): Promise<CodeCallExecuteResult> {
    const runs = this.get(CodeCallRunStoreToken);
    const { runId } = run;
    if (run.pause.needsReplayedCalls && !(await this.get(EnclaveService).replaysCallTimes())) {
      throw runNeedsReplayedCallsError(runId);
    }
    const correctedArguments = sentArguments ?? run.pause.arguments;
    const legacyTool = this.legacyToolNameIn(run);
    if (legacyTool) {
      return {
        status: 'denied',
        reason:
          `Tool "${legacyTool}" is named as FrontMCP 1.x named it; 2.0 names it with "." ` +
          `("${legacyTool.split(':').join('.')}"), so the run was not resumed. Run the script again with the 2.0 names`,
        runId,
      };
    }
    const refusedTool = await this.toolNoLongerAllowed(run);
    if (refusedTool) {
      return {
        status: 'denied',
        reason: `Tool "${refusedTool}", whose result the run would replay, is no longer allowed for this caller; the run was not resumed`,
        runId,
      };
    }
    // The script's call passed the sequence checks with its own arguments; the corrected ones are judged here
    const argumentsRefusal = correctedArguments && argumentsRefusalOf(run.pause.call.tool, correctedArguments);
    if (argumentsRefusal) return { status: 'denied', reason: `${argumentsRefusal}; the run was not resumed`, runId };
    const correctionRefused = correctedArguments && (await this.reviewCorrection(run, correctedArguments));
    if (correctionRefused) return { ...correctionRefused, runId };
    const runMs = this.get(CodeCallConfig).getAll().resolvedVm.timeoutMs;
    const { keepPaused, ttlSeconds } = await claimPausedRun(runs, run, this, runMs, sentArguments);
    if (link !== undefined) await this.keepLinkedWhileResumed(runs, link, run, keepPaused, ttlSeconds);
    this.scriptRunId = runId;
    const { pause, journal, clock, random, outputs, startedAt } = run;
    const pending = { call: pause.call, arguments: correctedArguments };
    return this.runAndKeep(
      { script: pause.script, allowedTools: pause.allowedTools },
      { startedAt, source: { journal, clock, random, outputs, pending }, keepPaused, pause, link },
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
   * scripts, and the stored script does not hold these arguments. Undefined when they allow it, or none are configured.
   */
  private async reviewCorrection(
    run: CodeCallPausedRunRecord,
    correctedArguments: Record<string, unknown>,
  ): Promise<CodeCallReviewResult | undefined> {
    const service = this.tryGet(CodeCallReviewService);
    if (!service?.hasReviewers) return undefined;
    const code = invocationScriptOf(run.pause.call.tool, correctedArguments);
    const surface = getCallSurface();
    const config = this.get(CodeCallConfig);
    const review = await createRunReview(
      service,
      {
        scope: this.scope,
        config,
        authInfo: this.authInfo,
        judge: (name) => checkCodeCallToolAccess<ToolEntry>(this.scope, config, name, { directCall: true, surface }),
        directCall: true,
        approvalService: this.tryGet(ApprovalServiceViewToken),
        canElicit: false,
        granted: new Set(),
        approvalLedger: this.tryGet(CodeCallApprovalLedgerToken),
        runId: run.runId,
        reviewersOnly: true,
      },
      sha256Hex(code),
    );
    return reviewInvocation(review, code, reviewContextOf(this, surface));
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
   * A tool whose recorded result the run would replay that the caller may no longer call, as a live call would find, or
   * whose name reaches another tool now.
   */
  private async toolNoLongerAllowed(run: CodeCallPausedRunRecord): Promise<string | undefined> {
    const withheld = await toolsWithheldFromCaller(this.scope, this.authInfo);
    const allowedTools = run.pause.allowedTools && new Set(run.pause.allowedTools);
    const surface = getCallSurface();
    const replayedTools = run.journal
      .filter((entry) => entry.outcome === 'success' && !isBlockedSelfReference(entry.tool))
      .map(({ tool, fullName }) => [`${tool} ${fullName}`, { tool, fullName }] as const);
    const refused = [...new Map(replayedTools).values()].find(({ tool, fullName }) => {
      const access = checkCodeCallToolAccess<ToolEntry>(this.scope, this.get(CodeCallConfig), tool, { surface });
      if (!access.allowed || withheld.has(access.entry.fullName)) return true;
      if (fullName !== undefined && fullName !== access.entry.fullName) return true;
      return allowedTools !== undefined && !allowedTools.has(tool);
    });
    return refused?.tool;
  }

  /**
   * Runs the script, and each time a person approves, through elicitation, the call it stopped at, resumes it from that
   * call, replaying the attempt that stopped (or runs it again from `source` when it could not pause there). Without
   * `review` or `budgets`, or without a client that can ask, it runs once.
   */
  private async runApproved(
    input: ExecuteToolInput,
    scriptHash: string,
    newJournal: (source: RunReplaySource | undefined) => RunJournal,
    source: RunReplaySource | undefined,
  ): Promise<ReviewedAttempt> {
    const reviewService = this.tryGet(CodeCallReviewService);
    const approvedByPerson = new Set<string>();
    const approvesCalls = reviewService !== undefined || this.tryGet(CodeCallBudgetStoreToken) !== undefined;
    const canElicit = approvesCalls && clientCanElicit(this.scope, this.tryGetContext());
    let replayed = source;
    let callsBefore = 0;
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
      const subject = this.approvalSubjectOf(pending, input.script);
      const question = approvalQuestionOf(reason, pending, subject);
      if (!question) {
        return this.unaskedApproval(attempt, reason, pending.call && !subject.tool ? TOOL_GONE_REASON : undefined);
      }
      let answer: Awaited<ReturnType<typeof this.elicit<typeof approvalAnswerSchema>>>;
      try {
        answer = await untilCancelled(this.signal, () =>
          runInInputScope(approvalScopeOf(pending, stoppedScopeOf(this.scriptRunId, attempt.journal)), () =>
            this.elicit(question, approvalAnswerSchema),
          ),
        );
      } catch (error: unknown) {
        if (this.signal?.aborted) return { ...attempt, result: CANCELLED_RESULT };
        if (!isInputRequired(error)) throw error;
        return { ...attempt, stoppedFor: error, askedClient: true };
      }
      if (answer.status !== 'accept' || answer.content?.approve !== true) {
        return {
          ...attempt,
          result: { status: 'denied', reason: `${attempt.result.reason}; the person did not approve it` },
        };
      }
      approvedByPerson.add(pending.reference.id);
      const next = retrySourceOf(attempt.result.status, attempt.journal, replayed);
      if (!next) break;
      replayed = next.source;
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
    return { ...attempt, result: { status: 'denied', reason: `${reason}; ${unasked}` } };
  }

  private async attemptRun(
    input: ExecuteToolInput,
    scriptHash: string,
    journal: RunJournal,
    reviewService: CodeCallReviewService | undefined,
    approvedByPerson: Set<string>,
    canElicit: boolean,
  ): Promise<ReviewedAttempt> {
    const surface = getCallSurface();
    const judge = judgeEachCallOnce((name) => this.checkToolPolicy(name, surface));
    const caller: RunReviewCaller = {
      scope: this.scope,
      config: this.get(CodeCallConfig),
      authInfo: this.authInfo,
      judge,
      allowedTools: input.allowedTools ? new Set(input.allowedTools) : undefined,
      approvalService: this.tryGet(ApprovalServiceViewToken),
      canElicit,
      granted: approvedByPerson,
      approvalLedger: this.tryGet(CodeCallApprovalLedgerToken),
      runId: this.scriptRunId,
      journal,
      canPause: () => pausableSoFar(journal),
    };
    const review = reviewService ? await createRunReview(reviewService, caller, scriptHash) : undefined;
    const approval = {
      approvals: approvalsOf(caller, scriptHash, reviewService),
      grantedByPerson: approvedByPerson,
      canApprove: caller.approvalService !== undefined || canElicit,
      effectsSoFar: effectsSoFarOf(caller),
      canPause: (callIndex?: number) => pausableSoFar(journal, callIndex),
      toolOf: ({ toolName, callIndex }: BudgetCall) => {
        const access = judge(toolName, callIndex);
        return access.allowed && (caller.allowedTools?.has(toolName) ?? true) ? access.entry.fullName : undefined;
      },
    };
    const budgets = budgetMeterOf(this.tryGet(CodeCallBudgetStoreToken), this, approval, this.logger);
    const effectsSoFar = () => approval.effectsSoFar();
    const effectsBesides = (positions?: ReadonlySet<number>, entered?: ReadonlySet<number>) =>
      effectsBesidesOf(caller, positions, entered);
    try {
      const result = await this.runScript(input, journal, judge, review, budgets);
      return { result, journal, review, budgets, effectsSoFar, effectsBesides };
    } catch (error: unknown) {
      if (!(error instanceof RunStoppedForClient)) throw error;
      const { signal, positions, signalAt, entered } = error;
      const stopped = { stoppedFor: signal, stoppedAt: positions, signalAt, enteredAt: entered };
      return { result: error.result, journal, review, budgets, effectsSoFar, effectsBesides, ...stopped };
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
    answer: CodeCallExecuteResult['status'],
    journal: RunJournal,
    input: ExecuteToolInput,
    previous: RunReplaySource | undefined,
  ): PausedRun | undefined {
    if (!journal.replay) return undefined;
    const paused = pausedRunOf(run, answer, journal, input, this.get(CodeCallConfig).getAll().runs.pause, previous);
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
    review?: RunReview,
    budgets?: BudgetMeter,
  ): Promise<CodeCallExecuteResult> {
    const { script, allowedTools } = input;
    // Aborted when the client cancels the call of this tool: the calls it makes stop with it
    const { signal } = this;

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
    // `getTool` answers synchronously, so the tools the caller's authorities or `enabled` withhold are judged now.
    const withheld = await toolsWithheldFromCaller(this.scope, this.authInfo);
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
          const error = markClientStop(toolCallErrorOf(stoppedFor.signal, name));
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

        // ============================================================
        // Tool execution through the proper flow system
        // This ensures hooks, validation, quota, and all middleware run
        // ============================================================
        toolCallCount += 1;
        if (call) journal.reaches(call.callIndex, decision.entry.fullName);
        audit?.logToolCallStart(executionId, name, callDepth);
        const toolCallStartedAt = Date.now();
        const budgetedCall = budgets?.startCall({ toolName: name, args: toolInput, callIndex: call?.callIndex });
        let failedInputValidation = (): boolean => false;
        let enteredTool = false;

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
                  enteredTool = true;
                },
              },
              {
                name: request.params.name,
                isJudged: (found) =>
                  isJudgedTool(this.scope, this.get(CodeCallConfig), decision.entry, found, { surface: callerSurface }),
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
          const mcpResult = call
            ? await runInInputScope(`codecall/${this.scriptRunId}/${call.callIndex + 1}`, runFlow)
            : await runFlow();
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
          if (passesThroughCallTool(failure) && failure !== stopSoFar()?.signal) {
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
          else if (enteredTool) markReachedTool(sanitizedError);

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
            audit?.logSecurityAccessDenied(executionId, name, "withheld by the tool's authorities or enabled");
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
    // same `{ throwOnError: false }` results. Only tools the policy allows get a binding, so the
    // bindings do not enumerate withheld tool names.
    try {
      const policyConfig = readCodeCallPolicyConfig(this.get(CodeCallConfig));
      const callableTools = this.scope.tools
        .getTools(true)
        .filter(
          (tool) => checkCodeCallToolPolicy(toCodeCallPolicyTool(tool, undefined, this.scope), policyConfig).allowed,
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
        return reviewResultOf(reviewOutcome, pending);
      }

      // Map execution result to CodeCall result
      if (executionResult.timedOut) {
        audit?.logExecutionTimeout(executionId, script, durationMs);
        // A tool that was still running when the script ended may yet complete: say so, since
        // nothing rolls its effects back.
        const pending = executionResult.stats?.pendingToolCalls ?? 0;
        return {
          status: 'timeout',
          error: {
            message:
              `Script execution timed out after ${config.getAll().resolvedVm.timeoutMs}ms` +
              (pending > 0
                ? ` (${pending} tool call${pending === 1 ? ' was' : 's were'} still running; ` +
                  'the script did not receive the result, and the effects are not rolled back)'
                : ''),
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
  protected requestKey(): string {
    return this.runRequest as string;
  }

  async execute(input: ExecuteToolInput): Promise<CodeCallExecuteResult> {
    this.runRequest = executeRequestKeyOf(input);
    const carried = this.carriedContinuation();
    if (carried?.ended) throw runAlreadyEndedError(carried.runId);
    if (carried?.pauseId)
      return this.continuePausedRun(await this.carriedRunOf(carried, input), undefined, this.runRequest);
    if (carried) this.scriptRunId = carried.runId;
    const linked = carried || this.carriesRuns() ? undefined : await this.linkedRunOf(input);
    if (linked) return this.continuePausedRun(linked, undefined, this.runRequest);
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
