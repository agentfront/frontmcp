import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { JobRunNotFoundError, JobsDisabledError } from '../../errors';
import type { JobExecutionManager } from '../../job/execution/job-execution.manager';
import { mayAccessRun } from '../../job/job-run-access';
import type { WorkflowRunRecord } from '../../job/store/job-state.interface';

@Tool({
  name: 'get_workflow_status',
  description: 'Get the execution status of a workflow run with per-step results.',
  inputSchema: {
    runId: z.string().describe('Run ID returned from execute_workflow'),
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
    workflowName: z.string().optional(),
    state: z.string(),
    stepResults: z
      .record(
        z.string(),
        z.object({
          state: z.string(),
          outputs: z.record(z.string(), z.unknown()).optional(),
          error: z.object({ message: z.string(), name: z.string().optional() }).optional(),
        }),
      )
      .optional(),
    startedAt: z.number(),
    completedAt: z.number().optional(),
  },
})
export default class GetWorkflowStatusTool extends ToolContext {
  async execute(input: { runId: string; runToken?: string }) {
    const scope = this.scope as unknown as { _jobExecutionManager?: JobExecutionManager };
    const executionManager = scope._jobExecutionManager;

    if (!executionManager) {
      return this.fail(new JobsDisabledError('workflow'));
    }

    const record = await executionManager.getStatus(input.runId);
    // Scoped to the caller who started the run — step results carry the
    // workflow's inputs and outputs (GHSA-58v2-gpcc-jmqv).
    if (!record || !(await mayAccessRun(this.scope, record, 'read', this.authInfo, input.runToken))) {
      return this.fail(new JobRunNotFoundError(input.runId, 'execute_workflow'));
    }

    const workflowRecord = record as WorkflowRunRecord;
    return {
      runId: record.runId,
      workflowName: workflowRecord.workflowName,
      state: record.state,
      stepResults: workflowRecord.stepResults,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
    };
  }
}
