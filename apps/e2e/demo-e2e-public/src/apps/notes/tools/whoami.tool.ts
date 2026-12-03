import { Tool, ToolContext } from '@frontmcp/sdk';

/** Reports the caller a request runs as: whether it is anonymous, and the scopes and roles it holds. */
@Tool({ name: 'whoami', description: 'Report the caller this request runs as', inputSchema: {} })
export default class WhoamiTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    return { anonymous: this.auth.isAnonymous, scopes: [...this.auth.scopes], roles: [...this.auth.roles] };
  }
}
