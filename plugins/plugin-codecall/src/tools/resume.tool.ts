import { getCallSurface, Tool, type ToolEntry } from '@frontmcp/sdk';
import { sha256Hex } from '@frontmcp/utils';

import CodeCallConfig from '../providers/code-call.config';
import { CodeCallApprovalLedgerToken } from '../review/approval-ledger';
import { createRunReview, reviewContextOf } from '../review/create-run-review';
import { ApprovalServiceViewToken } from '../review/review-approvals';
import { invocationScriptOf, reviewInvocation } from '../review/review-invocation';
import type { CodeCallReviewResult } from '../review/review-result';
import CodeCallReviewService from '../review/review.service';
import { pausedAnswerOf } from '../runs/run-pause';
import type { CodeCallPausedRunRecord } from '../runs/run-record.store';
import { CodeCallRunStoreToken } from '../runs/run-record.types';
import { checkCodeCallToolAccess, isBlockedSelfReference } from '../security';
import {
  isCallAllowed,
  toolsSwitchedOffNow,
  toolsWithheldByAuthorities,
} from '../security/codecall-discovery-authorities';
import EnclaveService from '../services/enclave.service';
import type { CodeCallExecuteResult } from './execute.schema';
import { CodeCallScriptTool } from './execute.tool';
import { claimPausedRun, readPausedRun, runNeedsReplayedCallsError, runNotFoundError } from './paused-runs';
import {
  resumeToolDescription,
  resumeToolInputSchema,
  resumeToolOutputSchema,
  type ResumeToolInput,
} from './runs.schema';

/**
 * Resumes a paused run, once: it runs the run's script again, answers the calls before the paused one from the run's
 * journal, and runs the paused call live, with the agent's corrected arguments when it sent them. The caller must own
 * the run and may still call every tool whose result it replays; the run's own checks and review apply to the rest.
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

  async execute({ runId, arguments: sentArguments }: ResumeToolInput): Promise<CodeCallExecuteResult> {
    const runs = this.tryGet(CodeCallRunStoreToken);
    if (!runs?.keepsResultsOf(this)) throw runNotFoundError(runId);
    const run = await readPausedRun(runs, runId, this);
    if (run.pause.needsReplayedCalls && !(await this.get(EnclaveService).replaysCallTimes())) {
      throw runNeedsReplayedCallsError(runId);
    }
    const correctedArguments = sentArguments ?? run.pause.arguments;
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
    if (correctionRefused) return { ...correctionRefused, ...stillPaused };
    const keepPaused = await claimPausedRun(runs, run, this, this.get(CodeCallConfig).getAll().resolvedVm.timeoutMs);
    this.scriptRunId = runId;
    const { pause, journal, clock, random, outputs, startedAt } = run;
    const pending = { call: pause.call, arguments: correctedArguments };
    return this.runAndKeep(
      { script: pause.script, allowedTools: pause.allowedTools },
      { startedAt, source: { journal, clock, random, outputs, pending }, keepPaused, pause },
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
