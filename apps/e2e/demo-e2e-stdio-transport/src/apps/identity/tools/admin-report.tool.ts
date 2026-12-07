import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'admin-report',
  description: 'A report only an admin may read',
  inputSchema: {},
  authorities: 'admin',
})
export default class AdminReportTool extends ToolContext {
  async execute(): Promise<string> {
    return 'admin report';
  }
}
