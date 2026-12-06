import { Tool, ToolContext, ToolCredentialsRequiredError } from '@frontmcp/sdk';

/** Starts a deploy, which needs a GitHub credential this server never holds. */
@Tool({ name: 'deploys-start', description: 'Start a deploy with the GitHub credential', inputSchema: {} })
export default class DeploysStartTool extends ToolContext {
  async execute(): Promise<{ deployed: true }> {
    throw new ToolCredentialsRequiredError({ toolId: 'deploys-start', providers: ['github'] });
  }
}
