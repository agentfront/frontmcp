import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'principal', description: 'Returns the caller principal', inputSchema: {} })
export default class PrincipalTool extends ToolContext {
  async execute() {
    return { principal: this.auth.principal ?? null };
  }
}
