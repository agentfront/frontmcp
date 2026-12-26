import { DashboardPlugin } from '@frontmcp/plugin-dashboard';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'search_tickets',
  description: 'Search support tickets',
  inputSchema: { query: z.string() },
  outputSchema: { tickets: z.array(z.string()) },
})
export class SearchTickets extends ToolContext {
  async execute({ query }: { query: string }) {
    return { tickets: [`T-1: ${query}`] };
  }
}

@App({ id: 'help-desk', name: 'Help Desk', tools: [SearchTickets] })
export class HelpDeskApp {}

/** The dashboard's options. It shows every tool of the server, so nobody opens it without the token. */
export function dashboardFor(token: string | undefined) {
  if (!token) throw new Error('Set DASHBOARD_TOKEN to a long random value: the dashboard needs a token');
  return DashboardPlugin.init({ enabled: true, auth: { enabled: true, token } });
}
