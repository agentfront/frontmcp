import { PublicMcpError, Tool } from '@frontmcp/sdk';

import CodeCallConfig from '../providers/code-call.config';
import { requestKeyOf } from '../runs/run-continuation';
import { argumentsHashOf } from '../runs/run-journal';
import { sentForCallOf } from '../runs/run-pause';
import type { CodeCallPausedRunRecord, CodeCallRunStore } from '../runs/run-record.store';
import { CodeCallRunStoreToken } from '../runs/run-record.types';
import type { CodeCallExecuteResult } from './execute.schema';
import { CodeCallScriptTool } from './execute.tool';
import {
  ARGUMENTS_NOT_NOTED,
  argumentsNotNotedError,
  keepCorrection,
  notResumedAnswer,
  readPausedRun,
  runAlreadyContinuedError,
  RunIsOverError,
  runNotFoundError,
  UNVERIFIED_RETRY,
} from './paused-runs';
import {
  resumeToolDescription,
  resumeToolInputSchema,
  resumeToolOutputSchema,
  type ResumeToolInput,
} from './runs.schema';

/**
 * Resumes a paused run, once: it runs the run's script again, answers the calls before the paused one from the run's
 * journal, and runs the paused call live, with the agent's corrected arguments when it sent them. A run a client
 * signal paused is resumed the same way, and a client's retry of this request continues the run it paused. The caller
 * must own the run and may still call every tool whose result it replays; the run's own checks and review apply to
 * the rest.
 */
@Tool({
  name: 'codecall.resume',
  cache: { ttl: 0, slideWindow: false },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
  description: resumeToolDescription,
  inputSchema: resumeToolInputSchema,
  outputSchema: resumeToolOutputSchema,
})
export default class ResumeTool extends CodeCallScriptTool {
  async execute(input: ResumeToolInput): Promise<CodeCallExecuteResult> {
    const { runId, arguments: sentArguments, position } = input;
    const requestKey = requestKeyOf('codecall.resume', { runId, arguments: sentArguments, position });
    return this.servedAs(requestKey, async () => {
      const placed = await this.place(input);
      return 'status' in placed ? placed : this.continuePausedRun(placed.run, placed.isCorrected);
    });
  }

  /**
   * Reads the run, and finds which call the resume is for: its `position` names it, or its arguments do, once an earlier
   * resume sent them. The answer when that is another call than the paused one, or may be; else the run, whose pause
   * keeps the arguments from here on. Those it does not get are noted beside it, so they are never taken for a new
   * correction later, when the run is paused before another call. A verified retry gives the pause nothing: it is found by
   * its own arguments, which the run took before the client was asked, and the pause may have got others since.
   */
  private async place(input: ResumeToolInput): Promise<PlacedResume | CodeCallExecuteResult> {
    const { runId, arguments: sentArguments, position } = input;
    const runs = this.tryGet(CodeCallRunStoreToken);
    if (!runs?.keepsResultsOf(this)) throw runNotFoundError(runId);
    let isNoted = sentArguments === undefined;
    try {
      const run = await readPausedRun(runs, runId, this);
      const notedFor = sentArguments && sentForCallOf(run.pause, sentArguments);
      isNoted ||= notedFor !== undefined;
      const { carried } = this.call;
      if (carried) {
        if (carried.runId !== runId || carried.pauseId !== run.pause.id) throw runAlreadyContinuedError(runId);
        return { run };
      }
      const sentFor = position ?? notedFor;
      if (sentFor !== run.pause.call.position) {
        const why = await this.whyNotForPausedCall(runs, input, sentFor);
        if (why) {
          const isKnown = isNoted || (await this.noteUnplaced(runs, runId, sentArguments));
          return notResumedAnswer(run, isKnown ? why : `${why}, and ${ARGUMENTS_NOT_NOTED}`);
        }
      }
      if (!sentArguments) return { run };
      return { run: await keepCorrection(runs, run, this, sentArguments), isCorrected: true };
    } catch (error: unknown) {
      isNoted ||= error instanceof RunIsOverError;
      if (isNoted || (await this.noteUnplaced(runs, runId, sentArguments))) throw error;
      // The answer does not say what failed there
      if (!(error instanceof PublicMcpError)) this.logFailure('read the run of a resume that was refused', error);
      throw argumentsNotNotedError(runId, error);
    }
  }

  /** Why the resume is not, or may not be, for the paused call, when it is for `sentFor`; undefined for a new one. */
  private async whyNotForPausedCall(
    runs: CodeCallRunStore,
    { runId, arguments: sentArguments, position }: ResumeToolInput,
    sentFor: number | undefined,
  ): Promise<string | undefined> {
    if (sentFor !== undefined) {
      const what = position === undefined ? 'These arguments were sent' : 'This codecall.resume is';
      return `${what} for call ${sentFor} of the run`;
    }
    if (!sentArguments) return undefined;
    const unknown = 'so it is not known which call its arguments are for';
    if (this.isUnverifiedRetry()) {
      return `${UNVERIFIED_RETRY}, ${unknown}`;
    }
    if (await runs.mayBeUnplaced(runId, this, argumentsHashOf(sentArguments))) {
      return `This request may repeat an earlier one that was refused, ${unknown}`;
    }
    return undefined;
  }

  /** Notes the arguments of a refused resume; false when the store failed twice, and the answer is to say so. */
  private async noteUnplaced(runs: CodeCallRunStore, runId: string, sentArguments: unknown): Promise<boolean> {
    const { lifetimeSeconds } = this.get(CodeCallConfig).getAll().runs.pause;
    const note = () => runs.noteUnplaced(runId, this, argumentsHashOf(sentArguments), lifetimeSeconds);
    try {
      await note().catch(note);
      return true;
    } catch (error: unknown) {
      this.logFailure('note the arguments of a resume that was refused', error);
      return false;
    }
  }

  private logFailure(what: string, error: unknown): void {
    this.logger?.warn(`codecall: could not ${what}`, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** A resume that is for the paused call: the run, and whether its pause just got the arguments the resume sent. */
interface PlacedResume {
  run: CodeCallPausedRunRecord;
  isCorrected?: boolean;
}
