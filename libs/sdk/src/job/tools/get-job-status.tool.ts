import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { JobRunNotFoundError, JobsDisabledError } from '../../errors';
import type { JobExecutionManager } from '../execution/job-execution.manager';
import { mayAccessRun } from '../job-run-access';

@Tool({
  name: 'get_job_status',
  description: 'Get the execution status of a job run by runId.',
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
    jobName: z.string(),
    state: z.string(),
    result: z.unknown().optional(),
    error: z
      .object({
        message: z.string(),
        name: z.string(),
      })
      .optional(),
    startedAt: z.number(),
    completedAt: z.number().optional(),
    attempt: z.number(),
    logs: z.array(z.string()),
    progress: z
      .object({ progress: z.number(), total: z.number().optional(), message: z.string().optional() })
      .optional()
      .describe('The last progress the job reported with this.progress()'),
  },
})
export default class GetJobStatusTool extends ToolContext {
  async execute(input: { runId: string; runToken?: string }) {
    const scope = this.scope as unknown as { _jobExecutionManager?: JobExecutionManager };
    const executionManager = scope._jobExecutionManager;

    if (!executionManager) {
      return this.fail(new JobsDisabledError('job'));
    }

    const record = await executionManager.getStatus(input.runId);
    // A run record carries the job's inputs and results, so reads are scoped to
    // whoever started it. A foreign runId reads exactly like an unknown one, so
    // the error cannot be used to probe for live runs (GHSA-58v2-gpcc-jmqv).
    if (!record || !(await mayAccessRun(this.scope, record, 'read', this.authInfo, input.runToken))) {
      return this.fail(new JobRunNotFoundError(input.runId));
    }

    return {
      runId: record.runId,
      jobName: record.jobName,
      state: record.state,
      result: record.result,
      error: record.error,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      attempt: record.attempt,
      logs: record.logs,
      ...(record.progress && { progress: record.progress }),
    };
  }
}
