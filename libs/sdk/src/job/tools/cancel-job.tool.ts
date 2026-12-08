import { z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { JobRunNotFoundError, JobsDisabledError } from '../../errors';
import { jobExecutionManagerOf, mayAccessRun } from '../job-run-access';

@Tool({
  name: 'cancel_job',
  description:
    'Cancel a job or workflow run by runId. The cancel is kept in the job store, so the process running it stops it: ' +
    "a job's cleanup runs, and a workflow starts no more steps.",
  inputSchema: {
    runId: z.string().describe('Run ID returned from execute_job or execute_workflow'),
    runToken: z
      .string()
      .optional()
      .describe(
        'The runToken the start answered, once, to a caller without a signed-in user: proves that caller ' +
          'started the run. Keep it secret.',
      ),
  },
  outputSchema: {
    runId: z.string(),
    state: z.literal('cancelled'),
  },
})
export default class CancelJobTool extends ToolContext {
  async execute(input: { runId: string; runToken?: string }) {
    const executionManager = jobExecutionManagerOf(this.scope);
    if (!executionManager) {
      return this.fail(new JobsDisabledError('job'));
    }

    // A run the caller may not cancel reads like an unknown one (GHSA-58v2-gpcc-jmqv)
    const record = await executionManager.getStatus(input.runId);
    if (!record || !(await mayAccessRun(this.scope, record, 'delete', this.authInfo, input.runToken))) {
      return this.fail(new JobRunNotFoundError(input.runId));
    }

    await executionManager.cancel(input.runId);
    return { runId: input.runId, state: 'cancelled' as const };
  }
}
