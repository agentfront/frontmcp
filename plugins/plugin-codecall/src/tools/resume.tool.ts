import { getCallSurface, PublicMcpError, Tool, type ToolEntry } from '@frontmcp/sdk';
import { sha256Hex } from '@frontmcp/utils';

import CodeCallConfig from '../providers/code-call.config';
import { CodeCallApprovalLedgerToken } from '../review/approval-ledger';
import { createRunReview, reviewContextOf } from '../review/create-run-review';
import { ApprovalServiceViewToken } from '../review/review-approvals';
import { invocationScriptOf, reviewInvocation } from '../review/review-invocation';
import type { CodeCallReviewResult } from '../review/review-result';
import CodeCallReviewService from '../review/review.service';
import { argumentsHashOf } from '../runs/run-journal';
import { pausedAnswerOf, sentForCallOf } from '../runs/run-pause';
import type { CodeCallPausedRunRecord, CodeCallRunStore } from '../runs/run-record.store';
import { CodeCallRunStoreToken, type CodeCallPendingCall } from '../runs/run-record.types';
import { checkCodeCallToolAccess, isBlockedSelfReference } from '../security';
import {
  isCallAllowed,
  toolsSwitchedOffNow,
  toolsWithheldByAuthorities,
} from '../security/codecall-discovery-authorities';
import EnclaveService from '../services/enclave.service';
import type { CodeCallExecuteResult } from './execute.schema';
import { CodeCallScriptTool } from './execute.tool';
import {
  CANCEL_FIRST,
  claimPausedRun,
  keepCorrection,
  readPausedRun,
  runNeedsReplayedCallsError,
  runNotFoundError,
  runNotPausedError,
} from './paused-runs';
import {
  resumeToolDescription,
  resumeToolInputSchema,
  resumeToolOutputSchema,
  type ResumeToolInput,
} from './runs.schema';

/**
 * Resumes a paused run, once: it runs the run's script again, answers the calls before the paused one from the run's
 * journal, and runs the paused call live, with the corrected arguments the run keeps for it. The caller must own the run
 * and may still call every tool whose result it replays; the run's own checks and review apply to the rest.
 */
@Tool({
  name: 'codecall:resume',
  cache: { ttl: 0, slideWindow: false },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
  description: resumeToolDescription,
  inputSchema: resumeToolInputSchema,
  outputSchema: resumeToolOutputSchema,
})
export default class ResumeTool extends CodeCallScriptTool {
  protected override readonly resumesRun = true;

  async execute(input: ResumeToolInput): Promise<CodeCallExecuteResult> {
    const runs = this.tryGet(CodeCallRunStoreToken);
    if (!runs?.keepsResultsOf(this)) throw runNotFoundError(input.runId);
    const placed = await this.place(runs, input);
    return 'status' in placed ? placed : this.resume(runs, placed.run, placed.sentArguments);
  }

  /**
   * Reads the run, and finds which call the resume is for: its `position` names it, or its arguments do, once an earlier
   * resume sent them. The answer when that is another call than the paused one, or may be; else the run, whose pause
   * keeps the arguments from here on. Those it does not get are noted beside it, so they are never taken for a new
   * correction later, when the run is paused before another call.
   */
  private async place(
    runs: CodeCallRunStore,
    { runId, arguments: sentArguments, position }: ResumeToolInput,
  ): Promise<PlacedResume | CodeCallExecuteResult> {
    let isNoted = sentArguments === undefined;
    try {
      const run = await readPausedRun(runs, runId, this);
      const notedFor = sentArguments && sentForCallOf(run.pause, sentArguments);
      isNoted ||= notedFor !== undefined;
      const sentFor = position ?? notedFor;
      if (sentFor !== undefined && sentFor !== run.pause.call.position) {
        const what = position === undefined ? 'These arguments were sent' : 'This codecall:resume is';
        return notResumedAnswer(run, `${what} for call ${sentFor} of the run`);
      }
      if (!sentArguments) return { run };
      if (sentFor === undefined && (await runs.mayBeUnplaced(runId, this, argumentsHashOf(sentArguments)))) {
        const why =
          'This request may repeat an earlier one that was refused, so it is not known which call its arguments are for';
        return notResumedAnswer(run, why);
      }
      const corrected = await keepCorrection(runs, run, this, sentArguments);
      isNoted = true;
      return { run: corrected, sentArguments };
    } catch (error: unknown) {
      // Nothing resumes a run that is gone
      isNoted ||= error instanceof PublicMcpError && error.code === 'RUN_NOT_FOUND';
      throw error;
    } finally {
      if (sentArguments && !isNoted) await this.noteUnplaced(runs, runId, sentArguments);
    }
  }

  private async noteUnplaced(
    runs: CodeCallRunStore,
    runId: string,
    sentArguments: Record<string, unknown>,
  ): Promise<void> {
    const { lifetimeSeconds } = this.get(CodeCallConfig).getAll().runs.pause;
    try {
      await runs.noteUnplaced(runId, this, argumentsHashOf(sentArguments), lifetimeSeconds);
    } catch (error: unknown) {
      this.logger?.warn('codecall: could not note the arguments of a resume that was refused', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async resume(
    runs: CodeCallRunStore,
    run: CodeCallPausedRunRecord,
    sentArguments: Record<string, unknown> | undefined,
  ): Promise<CodeCallExecuteResult> {
    const { runId } = run;
    if (run.pause.needsReplayedCalls && !(await this.get(EnclaveService).replaysCallTimes())) {
      throw runNeedsReplayedCallsError(runId);
    }
    const correctedArguments = run.pause.arguments;
    const stillPaused = { runId, paused: pausedAnswerOf(run.pause) };
    const refusedTool = await this.toolNoLongerAllowed(run);
    if (refusedTool) {
      return {
        status: 'denied',
        reason: `Tool "${refusedTool}", whose result the run would replay, is no longer allowed for this caller; the run was not resumed. It stays paused: codecall:resume it once the tool is allowed again, or codecall:cancel it before you send the calls that did not run in a new script`,
        ...stillPaused,
      };
    }
    const correctionRefused = correctedArguments && (await this.reviewCorrection(run, correctedArguments));
    if (correctionRefused) return { ...refusedCorrectionOf(correctionRefused, run.pause.call), ...stillPaused };
    const runMs = this.get(CodeCallConfig).getAll().resolvedVm.timeoutMs;
    const claim = await claimPausedRun(runs, run, this, runMs, sentArguments);
    // Another resume corrected the call since: this one was judged without those arguments
    if (argumentsHashOf(claim.run.pause.arguments) !== argumentsHashOf(correctedArguments)) {
      await claim.keepPaused().catch(() => false);
      throw runNotPausedError(runId, 'being resumed with other arguments');
    }
    this.scriptRunId = runId;
    const { pause, journal, clock, random, outputs, startedAt } = claim.run;
    const pending = { call: pause.call, arguments: correctedArguments };
    const source = { journal, clock, random, outputs, pending, sentArguments: pause.sentArguments };
    return this.runAndKeep(
      { script: pause.script, allowedTools: pause.allowedTools },
      { startedAt, source, keepPaused: claim.keepPaused, pause },
    );
  }

  /**
   * The server's reviewers' answer to the corrected call, as the one-call script `codecall:invoke` would send: they judge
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
    const review = await createRunReview(
      service,
      {
        scope: this.scope,
        config: this.get(CodeCallConfig),
        authInfo: this.authInfo,
        surface,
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
   * A tool whose recorded result the run would replay that the caller may no longer call, as a live call with the
   * arguments of the recorded one would find. A record without them, of an earlier version, is judged without arguments.
   */
  private async toolNoLongerAllowed(run: CodeCallPausedRunRecord): Promise<string | undefined> {
    const withheld = await toolsWithheldByAuthorities(this.scope, this.authInfo);
    const switchedOff = await toolsSwitchedOffNow(this.scope);
    const allowedTools = run.pause.allowedTools && new Set(run.pause.allowedTools);
    const surface = getCallSurface();
    for (const { outcome, tool, arguments: args } of run.journal) {
      if (outcome !== 'success' || isBlockedSelfReference(tool)) continue;
      const access = checkCodeCallToolAccess<ToolEntry>(this.scope, this.get(CodeCallConfig), tool, { surface });
      if (!access.allowed || (allowedTools && !allowedTools.has(tool))) return tool;
      const { entry } = access;
      if (switchedOff.has(entry.fullName)) return tool;
      const allowed = args
        ? await isCallAllowed(this.scope, this.authInfo, entry, args)
        : !withheld.has(entry.fullName);
      if (!allowed) return tool;
    }
    return undefined;
  }
}

/** A resume that is for the paused call: the run, with the corrected arguments the resume sent, if any. */
interface PlacedResume {
  run: CodeCallPausedRunRecord;
  sentArguments?: Record<string, unknown>;
}

/** The answer to a resume that is not, or may not be, for the call the run is paused before: nothing runs. */
function notResumedAnswer({ runId, pause }: CodeCallPausedRunRecord, why: string): CodeCallExecuteResult {
  const { position, tool } = pause.call;
  return {
    status: 'denied',
    reason:
      `${why}; the run is paused before call ${position}, "${tool}". It was not resumed, and nothing ran now. Send ` +
      `codecall:resume with "position": ${position} and the arguments for that call, or without arguments to make it ` +
      `with those it has; otherwise ${CANCEL_FIRST}`,
    runId,
    paused: pausedAnswerOf(pause),
  };
}

/** The reviewers' answer to corrected arguments, which says how to go on when they do not want the call as it is. */
function refusedCorrectionOf(
  refusal: CodeCallReviewResult,
  { position, tool }: CodeCallPendingCall,
): CodeCallReviewResult {
  const how = `send other arguments with codecall:resume, and "position": ${position}; otherwise ${CANCEL_FIRST}`;
  if (refusal.status === 'denied') return { ...refusal, reason: `${refusal.reason}; the run was not resumed: ${how}` };
  if (refusal.status !== 'needs_changes') return refusal;
  const message = `The run was not resumed, and stays paused before call ${position}, "${tool}"`;
  const finding = { rule: 'corrected-arguments', message, suggestion: `S${how.slice(1)}`, toolName: tool };
  return { ...refusal, findings: [...refusal.findings, finding] };
}
