import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { type WorkflowDynamicRecord } from '../../common/records/workflow.record';
import { InvalidInputError, JobNotAuthorizedError, JobsDisabledError } from '../../errors';
import { JobPermissionGuard } from '../../job/job-permission.guard';
import { mayChangeRuntimeEntry } from '../../job/job-run-access';

@Tool({
  name: 'remove_workflow',
  description: 'Remove a dynamic workflow by name.',
  inputSchema: {
    name: z.string().describe('Workflow name to remove'),
  },
  outputSchema: {
    success: z.boolean(),
    message: z.string(),
  },
  hideFromDiscovery: true,
})
export default class RemoveWorkflowTool extends ToolContext {
  async execute(input: { name: string }) {
    const workflowRegistry = this.scope.workflows;

    if (!workflowRegistry) {
      return this.fail(new JobsDisabledError('workflow'));
    }

    const workflow = workflowRegistry.findByName(input.name);
    if (!workflow) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }

    const allowed = await JobPermissionGuard.check(
      workflow.metadata.permissions,
      'delete',
      this.authInfo,
      this.scope.authoritiesContextBuilder,
    );
    if (!allowed) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }

    if (!workflow.isDynamic()) {
      const visible = await JobPermissionGuard.maySee(
        workflow.metadata.permissions,
        this.authInfo,
        this.scope.authoritiesContextBuilder,
      );
      if (!visible) return this.fail(new JobNotAuthorizedError(input.name));
      return this.fail(new InvalidInputError(`Workflow "${input.name}" is not dynamic and cannot be removed`));
    }

    const record = workflow.record as WorkflowDynamicRecord;
    const entry = { owner: record, permissions: record.metadata.permissions };
    if (!(await mayChangeRuntimeEntry(this.scope, entry, 'delete', this.authInfo))) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }
    // The checks above await, so the entry they admitted must still be the registered one
    if (workflowRegistry.findByName(input.name) !== workflow) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }

    const removed = workflowRegistry.removeDynamic(input.name);
    return {
      success: removed,
      message: removed ? `Workflow "${input.name}" removed` : `Failed to remove workflow "${input.name}"`,
    };
  }
}
