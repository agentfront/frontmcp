import { Tool, ToolContext } from '@frontmcp/sdk';

/** For everyone without the role `suspended`, people without any role included. */
@Tool({
  name: 'active-account',
  description: 'Reports on the account of the caller, unless it is suspended',
  inputSchema: {},
  authorities: { not: { roles: { any: ['suspended'] } } },
})
export default class ActiveAccountTool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}
