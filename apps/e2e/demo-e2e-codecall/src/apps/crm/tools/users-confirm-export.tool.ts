import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'users-confirm-export',
  description: 'Confirms an export of the users; the button of an MCP Apps page calls it',
  inputSchema: {},
  _meta: { ui: { visibility: ['app'] } },
})
export default class UsersConfirmExportTool extends ToolContext {
  async execute() {
    return { confirmed: true };
  }
}
