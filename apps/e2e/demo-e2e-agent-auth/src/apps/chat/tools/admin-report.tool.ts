import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'admin-report',
  description: 'A report for callers with the admin role',
  inputSchema: {},
  authorities: { roles: { any: ['admin'] } },
})
export default class AdminReportTool extends ToolContext {
  async execute() {
    return { report: 'ok' };
  }
}
