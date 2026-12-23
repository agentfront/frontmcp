import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { type JobEntry } from '../../common/entries/job.entry';
import { mayUseEntry } from '../job-run-access';

@Tool({
  name: 'list_jobs',
  description: 'List registered jobs with optional filtering by tags or labels.',
  inputSchema: {
    tags: z.array(z.string()).optional().describe('Filter by tags'),
    labels: z.record(z.string(), z.string()).optional().describe('Filter by labels'),
    query: z.string().optional().describe('Search query for name/description'),
  },
  outputSchema: {
    jobs: z.array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        labels: z.record(z.string(), z.string()).optional(),
        inputSchema: z.record(z.string(), z.unknown()).optional(),
      }),
    ),
    count: z.number(),
  },
})
export default class ListJobsTool extends ToolContext {
  async execute(input: { tags?: string[]; labels?: Record<string, string>; query?: string }) {
    const jobRegistry = this.scope.jobs;
    if (!jobRegistry) {
      return { jobs: [], count: 0 };
    }

    const jobs = jobRegistry.search(input.query, {
      tags: input.tags,
      labels: input.labels,
    });

    // Listing a job the caller may neither read nor execute leaks its name,
    // description and input schema. Filter to what this caller could actually
    // use (GHSA-58v2-gpcc-jmqv).
    const visible: JobEntry[] = [];
    for (const job of jobs as JobEntry[]) {
      if (await this.maySee(job)) visible.push(job);
    }

    const mapped = visible.map((j: JobEntry) => ({
      name: j.name,
      description: j.metadata.description,
      tags: j.getTags(),
      labels: j.getLabels(),
      inputSchema: j.getInputJsonSchema() ?? undefined,
    }));

    return {
      jobs: mapped,
      count: mapped.length,
    };
  }

  /**
   * A job is listable when the caller may use it: it passes the job's `list` rules and may submit a run of it, and a job
   * registered at runtime is its own (see `mayUseEntry`). A job the caller could never run is not shown to it.
   */
  private maySee(job: JobEntry): Promise<boolean> {
    const { authInfo } = this;
    const { authoritiesContextBuilder } = this.scope;
    return mayUseEntry(this.scope, job, ['list', 'create', 'execute'], { authInfo, authoritiesContextBuilder });
  }
}
