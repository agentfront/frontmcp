import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext, ToolCredentialsRequiredError } from '@frontmcp/sdk';

import { githubConnection } from './github-connect.tool';

/** Starts a deploy, which needs a GitHub credential this server holds only after `github-connect`. */
@Tool({
  name: 'deploys-start',
  description: 'Start a deploy with the GitHub credential',
  inputSchema: { env: z.string().describe('Environment to deploy') },
})
export default class DeploysStartTool extends ToolContext {
  async execute({ env }: { env: string }) {
    if (!githubConnection.connected) {
      throw new ToolCredentialsRequiredError({ toolId: 'deploys-start', providers: ['github'] });
    }
    githubConnection.deploys += 1;
    return { deployed: env };
  }
}
