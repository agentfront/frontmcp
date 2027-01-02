import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { type WorkflowDynamicRecord } from '../../common/records/workflow.record';
import {
  DynamicJobRegistrationDisabledError,
  InvalidInputError,
  JobNotAuthorizedError,
  JobsDisabledError,
} from '../../errors';
import { JobPermissionGuard } from '../../job/job-permission.guard';
import { mayChangeRuntimeEntry } from '../../job/job-run-access';
import {
  assertRuntimeWorkflowSize,
  runtimeWorkflowDescriptionSchema,
  runtimeWorkflowNameSchema,
  runtimeWorkflowStepsSchema,
  runtimeWorkflowTagsSchema,
} from './runtime-workflow.definition';

@Tool({
  name: 'update_workflow',
  description:
    'Update a workflow registered at runtime: its steps, description, tags or scheduling. The fields given replace its own.',
  inputSchema: {
    name: runtimeWorkflowNameSchema.describe('Workflow name to update'),
    description: runtimeWorkflowDescriptionSchema.optional().describe('New description'),
    steps: runtimeWorkflowStepsSchema.min(1).optional().describe('New step definitions'),
    tags: runtimeWorkflowTagsSchema.optional().describe('New tags'),
    startStepsWhenReady: z
      .boolean()
      .optional()
      .describe('New scheduling: true starts each step once its dependencies are done, false runs batches'),
  },
  outputSchema: {
    success: z.boolean(),
    workflowId: z.string(),
  },
  visibility: 'hidden',
})
export default class UpdateWorkflowTool extends ToolContext {
  async execute(input: {
    name: string;
    description?: string;
    steps?: Array<{
      id: string;
      jobName: string;
      input?: Record<string, unknown>;
      dependsOn?: string[];
      continueOnError?: boolean;
      timeout?: number;
    }>;
    tags?: string[];
    startStepsWhenReady?: boolean;
  }) {
    const workflowRegistry = this.scope.workflows;
    if (!workflowRegistry) {
      return this.fail(new JobsDisabledError('workflow'));
    }

    // Defense in depth, as register_workflow: the tool is registered only with `jobs.allowDynamicRegistration`
    if (!this.dynamicRegistrationEnabled()) {
      return this.fail(new DynamicJobRegistrationDisabledError('workflow'));
    }

    // A workflow the caller may not update reads like an unknown one, as remove_workflow's denial does
    const workflow = workflowRegistry.findByName(input.name);
    const builder = this.scope.authoritiesContextBuilder;
    if (
      !workflow ||
      !(await JobPermissionGuard.check(workflow.metadata.permissions, 'update', this.authInfo, builder))
    ) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }
    if (!workflow.isDynamic()) {
      if (!(await JobPermissionGuard.maySee(workflow.metadata.permissions, this.authInfo, builder))) {
        return this.fail(new JobNotAuthorizedError(input.name));
      }
      return this.fail(new InvalidInputError(`Workflow "${input.name}" is declared in code and cannot be updated`));
    }

    const record = workflow.record as WorkflowDynamicRecord;
    const entry = { owner: record, permissions: record.metadata.permissions };
    if (!(await mayChangeRuntimeEntry(this.scope, entry, 'update', this.authInfo))) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }
    // The checks above await, so the entry they admitted must still be the registered one
    if (workflowRegistry.findByName(input.name) !== workflow) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }
    const { description, steps, tags, startStepsWhenReady } = input;
    const metadata = {
      ...record.metadata,
      ...(description === undefined ? {} : { description }),
      ...(steps === undefined ? {} : { steps }),
      ...(tags === undefined ? {} : { tags }),
      ...(startStepsWhenReady === undefined ? {} : { startStepsWhenReady }),
    };
    assertRuntimeWorkflowSize(metadata);
    workflowRegistry.registerDynamic({ ...record, metadata });

    return { success: true, workflowId: record.provide };
  }

  private dynamicRegistrationEnabled(): boolean {
    const jobs = (this.scope.metadata as { jobs?: { allowDynamicRegistration?: boolean } } | undefined)?.jobs;
    return jobs?.allowDynamicRegistration === true;
  }
}
