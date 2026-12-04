import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { type JobDynamicRecord } from '../../common/records/job.record';
import { InvalidInputError, JobNotAuthorizedError, JobsDisabledError } from '../../errors';
import { JobPermissionGuard } from '../job-permission.guard';
import { mayChangeRuntimeEntry } from '../job-run-access';

@Tool({
  name: 'remove_job',
  description: 'Remove a dynamic job by name.',
  inputSchema: {
    name: z.string().describe('Job name to remove'),
  },
  outputSchema: {
    success: z.boolean(),
    message: z.string(),
  },
  hideFromDiscovery: true,
})
export default class RemoveJobTool extends ToolContext {
  async execute(input: { name: string }) {
    const jobRegistry = this.scope.jobs;

    if (!jobRegistry) {
      return this.fail(new JobsDisabledError('job'));
    }

    const job = jobRegistry.findByName(input.name);
    if (!job) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }

    const allowed = await JobPermissionGuard.check(
      job.metadata.permissions,
      'delete',
      this.authInfo,
      this.scope.authoritiesContextBuilder,
    );
    if (!allowed) {
      // Indistinguishable from "not found", so removal cannot be used to probe
      // which restricted jobs exist (GHSA-58v2-gpcc-jmqv).
      return this.fail(new JobNotAuthorizedError(input.name));
    }

    if (!job.isDynamic()) {
      const visible = await JobPermissionGuard.maySee(
        job.metadata.permissions,
        this.authInfo,
        this.scope.authoritiesContextBuilder,
      );
      if (!visible) return this.fail(new JobNotAuthorizedError(input.name));
      return this.fail(new InvalidInputError(`Job "${input.name}" is not a dynamic job and cannot be removed`));
    }

    const record = job.record as JobDynamicRecord;
    const entry = { owner: record, permissions: record.metadata.permissions };
    if (!(await mayChangeRuntimeEntry(this.scope, entry, 'delete', this.authInfo))) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }
    // The checks above await, so the entry they admitted must still be the registered one
    if (jobRegistry.findByName(input.name) !== job) {
      return this.fail(new JobNotAuthorizedError(input.name));
    }

    const removed = jobRegistry.removeDynamic(input.name);
    return {
      success: removed,
      message: removed ? `Job "${input.name}" removed` : `Failed to remove job "${input.name}"`,
    };
  }
}
