import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { DynamicJobRegistrationDisabledError, JobsDisabledError, ScriptJobNotSupportedError } from '../../errors';

@Tool({
  name: 'register_job',
  description: 'Refused: a job is declared in code with @Job, and a script given here is not run.',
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
  hideFromDiscovery: true,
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
      return this.fail(new JobsDisabledError());
    }

    // Defense in depth: the tool is normally not registered at all unless
    // `jobs.allowDynamicRegistration` is true, but a host that wires it up by
    // hand must not get an ungated arbitrary-script entry point
    // (GHSA-58v2-gpcc-jmqv).
    if (!this.dynamicRegistrationEnabled()) {
      return this.fail(new DynamicJobRegistrationDisabledError('job'));
    }

    return this.fail(new ScriptJobNotSupportedError(input.name));
  }

  private dynamicRegistrationEnabled(): boolean {
    const jobs = (this.scope.metadata as { jobs?: { allowDynamicRegistration?: boolean } } | undefined)?.jobs;
    return jobs?.allowDynamicRegistration === true;
  }
}
