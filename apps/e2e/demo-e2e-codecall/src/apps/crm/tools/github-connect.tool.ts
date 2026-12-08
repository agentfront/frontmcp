import { Tool, ToolContext } from '@frontmcp/sdk';

import { githubConnection } from '../data/github-connection';

/** Stands for the user connecting GitHub on its connect page: from now on `github-deploy` has its credential. */
@Tool({ name: 'github-connect', description: 'Connect GitHub, as the user would on its page', inputSchema: {} })
export default class GithubConnectTool extends ToolContext {
  async execute(): Promise<{ connected: true }> {
    githubConnection.connected = true;
    return { connected: true };
  }
}
