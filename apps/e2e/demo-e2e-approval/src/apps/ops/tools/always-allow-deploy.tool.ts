import { Tool, ToolContext } from '@frontmcp/sdk';

/** The gate keys approvals by the tool's full name, which includes its app id. */
const DEPLOY_SERVICE_TOOL_ID = 'ops:deploy-service';

@Tool({
  name: 'always-allow-deploy',
  description: 'Grants the calling user approval to run deploy-service in every session',
  inputSchema: {},
})
export default class AlwaysAllowDeployTool extends ToolContext {
  async execute(): Promise<{ approved: string }> {
    await this.approval.grantUserApproval(DEPLOY_SERVICE_TOOL_ID);
    return { approved: DEPLOY_SERVICE_TOOL_ID };
  }
}
