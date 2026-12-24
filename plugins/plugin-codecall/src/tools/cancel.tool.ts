import { Tool, ToolContext } from '@frontmcp/sdk';

import { executeRequestKeyOf } from '../runs/run-continuation';
import { CodeCallRunStoreToken } from '../runs/run-record.types';
import { claimPausedRun, readPausedRun, runNotFoundError, unpausedRunOf } from './paused-runs';
import {
  cancelToolDescription,
  runIdToolInputSchema,
  runStatusOutputSchema,
  type RunIdToolInput,
  type RunStatusOutput,
} from './runs.schema';

/**
 * Cancels one of the caller's paused runs: it claims the pause, so no resume can, keeps the run `cancelled`, and removes
 * the link of its `codecall.execute` request, so the same request no longer finds it.
 */
@Tool({
  name: 'codecall.cancel',
  cache: { ttl: 0, slideWindow: false },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
  description: cancelToolDescription,
  inputSchema: runIdToolInputSchema,
  outputSchema: runStatusOutputSchema,
})
export default class CancelTool extends ToolContext {
  async execute({ runId }: RunIdToolInput): Promise<RunStatusOutput> {
    const runs = this.tryGet(CodeCallRunStoreToken);
    if (!runs) throw runNotFoundError(runId);
    const run = await readPausedRun(runs, runId, this);
    await claimPausedRun(runs, run, this, 0);
    const endedAt = new Date().toISOString();
    await runs.keep(this, { ...unpausedRunOf(run), status: 'cancelled', endedAt });
    await runs
      .unlink(this, executeRequestKeyOf(run.pause), { runId, pauseId: run.pause.id })
      .catch((error: unknown) => {
        this.logger?.warn('codecall: could not remove the link of a cancelled run', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return { runId, status: 'cancelled', startedAt: run.startedAt, endedAt, calls: run.journal.length };
  }
}
