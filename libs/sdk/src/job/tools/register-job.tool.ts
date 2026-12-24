import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import type { ToolInputType, ToolOutputType } from '../../common/metadata/tool.metadata';
import { JobKind } from '../../common/records/job.record';
import { DynamicJobRegistrationDisabledError, JobAlreadyExistsError, JobsDisabledError } from '../../errors';
import { ANONYMOUS_REGISTRANT, makeRoomToRegister, registrantOf } from '../job-run-access';

@Tool({
  name: 'register_job',
  description: 'Register a dynamic job that runs in a sandboxed environment.',
  inputSchema: {
    name: z.string().describe('Job name'),
    description: z.string().optional().describe('Job description'),
    script: z.string().describe('JavaScript source code for the job'),
    inputSchema: z.record(z.string(), z.unknown()).optional().describe('JSON Schema for input'),
    outputSchema: z.record(z.string(), z.unknown()).optional().describe('JSON Schema for output'),
    tags: z.array(z.string()).optional().describe('Tags for categorization'),
  },
  outputSchema: {
    success: z.boolean(),
    jobId: z.string(),
  },
  visibility: 'hidden',
})
export default class RegisterJobTool extends ToolContext {
  async execute(input: {
    name: string;
    description?: string;
    script: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    tags?: string[];
  }) {
    const jobRegistry = this.scope.jobs;

    if (!jobRegistry) {
      return this.fail(new JobsDisabledError('job'));
    }

    // Defense in depth: the tool is normally not registered at all unless
    // `jobs.allowDynamicRegistration` is true, but a host that wires it up by
    // hand must not get an ungated arbitrary-script entry point
    // (GHSA-58v2-gpcc-jmqv).
    if (!this.dynamicRegistrationEnabled()) {
      return this.fail(new DynamicJobRegistrationDisabledError('job'));
    }

    // Check if job already exists
    const existing = jobRegistry.findByName(input.name);
    if (existing) {
      return this.fail(new JobAlreadyExistsError(input.name, 'job'));
    }

    const jobId = input.name;

    const owner = registrantOf(this.authInfo, this.scope.authoritiesContextBuilder);
    makeRoomToRegister(jobRegistry.getJobs(true), jobRegistry, owner, 'job');
    jobRegistry.registerDynamic({
      kind: JobKind.DYNAMIC,
      provide: jobId,
      metadata: {
        id: jobId,
        name: input.name,
        description: input.description,
        inputSchema: (input.inputSchema ?? {}) as unknown as ToolInputType,
        outputSchema: (input.outputSchema ?? {}) as unknown as ToolOutputType,
        tags: input.tags,
      },
      script: input.script,
      registeredBy: owner.ownerSub ?? ANONYMOUS_REGISTRANT,
      registeredAt: Date.now(),
      ...owner,
    });

    return { success: true, jobId };
  }

  private dynamicRegistrationEnabled(): boolean {
    const jobs = (this.scope.metadata as { jobs?: { allowDynamicRegistration?: boolean } } | undefined)?.jobs;
    return jobs?.allowDynamicRegistration === true;
  }
}
