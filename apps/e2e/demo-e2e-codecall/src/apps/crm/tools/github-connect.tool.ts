import { Tool, ToolContext } from '@frontmcp/sdk';

/** Whether the user connected GitHub, and how many deploys ran since. */
export const githubConnection = { connected: false, deploys: 0 };

/** Stands for the connect page: the user connects GitHub. */
@Tool({
  name: 'github-connect',
  description: 'Connect GitHub for deploys',
  inputSchema: {},
  codecall: { visibleInListTools: true, enabledInCodeCall: false },
})
export default class GithubConnectTool extends ToolContext {
  async execute() {
    githubConnection.connected = true;
    return { connected: true, deploys: githubConnection.deploys };
  }
}
