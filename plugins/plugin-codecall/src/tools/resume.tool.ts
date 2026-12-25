import { PublicMcpError, Tool } from '@frontmcp/sdk';

import CodeCallConfig from '../providers/code-call.config';
import { requestKeyOf } from '../runs/run-continuation';
import { argumentsHashOf } from '../runs/run-journal';
import { pausedAnswerOf, sentForCallOf } from '../runs/run-pause';
import type { CodeCallPausedRunRecord, CodeCallRunStore } from '../runs/run-record.store';
import { CodeCallRunStoreToken } from '../runs/run-record.types';
import type { CodeCallExecuteResult } from './execute.schema';
import { CodeCallScriptTool } from './execute.tool';
import {
  ARGUMENTS_NOT_NOTED,
  argumentsNotNotedError,
  CANCEL_FIRST,
  keepCorrection,
  readPausedRun,
  runAlreadyContinuedError,
  runNotFoundError,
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
      return 'status' in placed ? placed : this.continuePausedRun(placed.run, placed.sentArguments);
    });
  }

  /**
   * Reads the run, and finds which call the resume is for: its `position` names it, or its arguments do, once an earlier
   * resume sent them. The answer when that is another call than the paused one, or may be; else the run, whose pause
   * keeps the arguments from here on. Those it does not get are noted beside it, so they are never taken for a new
   * correction later, when the run is paused before another call.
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
      if (carried && (carried.runId !== runId || carried.pauseId !== run.pause.id)) {
        throw runAlreadyContinuedError(runId);
      }
      const sentFor = position ?? notedFor;
      if (sentFor !== run.pause.call.position) {
        // A verified retry goes on: its arguments went to the call they were for, or the pause keeps them
        if (carried) return { run };
        const why = await this.whyNotForPausedCall(runs, input, sentFor);
        if (why) {
          const isKnown = isNoted || (await this.noteUnplaced(runs, runId, sentArguments));
          return notResumedAnswer(run, isKnown ? why : `${why}, and ${ARGUMENTS_NOT_NOTED}`);
        }
      }
      if (!sentArguments) return { run };
      return { run: await keepCorrection(runs, run, this, sentArguments), sentArguments };
    } catch (error: unknown) {
      // Nothing resumes a run that is gone
      isNoted ||= error instanceof PublicMcpError && ['RUN_NOT_FOUND', 'RUN_CANCELLED'].includes(error.code);
      if (isNoted || (await this.noteUnplaced(runs, runId, sentArguments))) throw error;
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
      return `This request repeats an earlier one, but its requestState is missing or could not be verified, ${unknown}`;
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
      this.logger?.warn('codecall: could not note the arguments of a resume that was refused', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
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
      `codecall.resume with "position": ${position} and the arguments for that call, or without arguments to make it ` +
      `with those it has; otherwise ${CANCEL_FIRST}`,
    runId,
    paused: pausedAnswerOf(pause),
  };
}
