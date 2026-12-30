import { internalZ as z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../common';
import { type WorkflowEntry } from '../../common/entries/workflow.entry';
import { JobPermissionGuard } from '../../job/job-permission.guard';
import { isEntryOfCaller } from '../../job/job-run-access';

@Tool({
  name: 'list_workflows',
  description: 'List registered workflows with optional filtering by tags or labels.',
  inputSchema: {
    tags: z.array(z.string()).optional().describe('Filter by tags'),
    labels: z.record(z.string(), z.string()).optional().describe('Filter by labels'),
    query: z.string().optional().describe('Search query for name/description'),
  },
  outputSchema: {
    workflows: z.array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        trigger: z.string(),
        stepCount: z.number(),
        tags: z.array(z.string()).optional(),
      }),
    ),
    count: z.number(),
  },
})
export default class ListWorkflowsTool extends ToolContext {
  async execute(input: { tags?: string[]; labels?: Record<string, string>; query?: string }) {
    const workflowRegistry = this.scope.workflows;
    if (!workflowRegistry) {
      return { workflows: [], count: 0 };
    }

    const workflows = workflowRegistry.search(input.query, {
      tags: input.tags,
      labels: input.labels,
    });

    // Same disclosure rule as list_jobs: don't advertise a workflow the caller
    // could never run (GHSA-58v2-gpcc-jmqv).
    const visible: WorkflowEntry[] = [];
    for (const workflow of workflows as WorkflowEntry[]) {
      if (await this.maySee(workflow)) visible.push(workflow);
    }

    const mapped = visible.map((w: WorkflowEntry) => ({
      name: w.name,
      description: w.metadata.description,
      trigger: w.getTrigger(),
      stepCount: w.getSteps().length,
      tags: w.getTags(),
    }));

    return {
      workflows: mapped,
      count: mapped.length,
    };
  }

  private async maySee(workflow: WorkflowEntry): Promise<boolean> {
    const { authInfo } = this;
    const { authoritiesContextBuilder } = this.scope;
    if (!isEntryOfCaller(this.scope, workflow, authInfo, authoritiesContextBuilder)) return false;
    return JobPermissionGuard.maySee(workflow.metadata.permissions, authInfo, authoritiesContextBuilder);
  }
}
