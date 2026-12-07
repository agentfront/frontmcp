import { Tool, ToolContext, ToolCredentialsRequiredError } from '@frontmcp/sdk';

import { githubConnection } from '../data/github-connection';

/** Starts a deploy with the GitHub credential, which this server holds once `github-connect` ran. */
@Tool({ name: 'github-deploy', description: 'Start a deploy with the GitHub credential', inputSchema: {} })
export default class GithubDeployTool extends ToolContext {
  async execute(): Promise<{ deployed: true }> {
    if (!githubConnection.connected) {
      throw new ToolCredentialsRequiredError({ toolId: 'github-deploy', providers: ['github'] });
    }
    return { deployed: true };
  }
}
