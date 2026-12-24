import { Tool } from '@frontmcp/sdk';

import { requestKeyOf } from '../runs/run-continuation';
import { CodeCallRunStoreToken } from '../runs/run-record.types';
import type { CodeCallExecuteResult } from './execute.schema';
import { CodeCallScriptTool } from './execute.tool';
import { readPausedRun, runAlreadyContinuedError, runNotFoundError } from './paused-runs';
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
    const { runId, arguments: sentArguments } = input;
    const requestKey = requestKeyOf('codecall.resume', { runId, arguments: sentArguments });
    return this.servedAs(requestKey, () => this.resume(input));
  }

  private async resume({ runId, arguments: sentArguments }: ResumeToolInput): Promise<CodeCallExecuteResult> {
    const runs = this.tryGet(CodeCallRunStoreToken);
    if (!runs?.keepsResultsOf(this)) throw runNotFoundError(runId);
    const { carried } = this.call;
    const run = await readPausedRun(runs, runId, this);
    if (carried && (carried.runId !== runId || carried.pauseId !== run.pause.id)) throw runAlreadyContinuedError(runId);
    // A client's retry repeats the request that stopped the run: its arguments were applied then, to the call they named,
    // and a pause kept before any call holds them
    return this.continuePausedRun(run, this.isInputRetry() ? undefined : sentArguments);
  }
}
