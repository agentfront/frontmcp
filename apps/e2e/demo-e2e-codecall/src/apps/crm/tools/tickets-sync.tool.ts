import { Tool, ToolContext, ToolCredentialsRequiredError } from '@frontmcp/sdk';

/** Syncs tickets from GitHub, which this session never connected: it always needs the user to connect GitHub. */
@Tool({
  name: 'tickets-sync',
  description: 'Sync support tickets from GitHub issues',
  inputSchema: {},
})
export default class TicketsSyncTool extends ToolContext {
  async execute(): Promise<{ synced: number }> {
    throw new ToolCredentialsRequiredError({ toolId: 'tickets-sync', providers: ['github'] });
  }
}
