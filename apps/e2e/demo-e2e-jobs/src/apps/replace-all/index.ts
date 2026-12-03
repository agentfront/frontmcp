import { z } from '@frontmcp/lazy-zod';
import { App, Job, JobContext, Tool, ToolContext } from '@frontmcp/sdk';

@Job({
  name: 'nightly-cleanup',
  description: 'Closes stale tickets',
  inputSchema: {},
  outputSchema: { closed: z.number() },
})
export class NightlyCleanupJob extends JobContext {
  async execute() {
    return { closed: 3 };
  }
}

@Tool({ name: 'export_tickets', description: 'Exports every ticket as CSV', inputSchema: {} })
export class ExportTicketsTool extends ToolContext {
  async execute() {
    return { csv: 'id,title\nT-1,Cannot log in' };
  }
}

/** Adds export_tickets to the scope's tools with replaceAll(), which replaces the tools the scope itself owns. */
@Tool({ name: 'enable_exports', description: "Replaces the scope's own tools with export_tickets", inputSchema: {} })
export class EnableExportsTool extends ToolContext {
  async execute() {
    this.scope.tools.replaceAll([ExportTicketsTool], this.scope.tools.owner);
    return { enabled: true };
  }
}

/** A job next to a tool that calls replaceAll() on the scope's tools. */
@App({
  name: 'ReplaceAll',
  description: "Jobs next to a tool that replaces the scope's own tools",
  jobs: [NightlyCleanupJob],
  tools: [EnableExportsTool],
})
export class ReplaceAllApp {}
