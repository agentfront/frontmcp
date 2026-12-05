import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** The gate keys approvals by the tool's full name, which includes its app id. */
const DEPLOY_SERVICE_TOOL_ID = 'ops.deploy-service';

/** The id 1.x stored the same approval under, before owner and name were joined with `.`. */
const LEGACY_DEPLOY_SERVICE_TOOL_ID = 'ops:deploy-service';

const inputSchema = {
  /** Store the approval as 1.x did, under `ops:deploy-service`, to check that 2.0 still reads it. */
  legacyId: z.boolean().optional(),
};

const outputSchema = z.object({
  approved: z.string(),
});

type Input = z.infer<z.ZodObject<typeof inputSchema>>;
type Output = z.infer<typeof outputSchema>;

@Tool({
  name: 'approve-deploy',
  description: 'Grants the calling session approval to run deploy-service',
  inputSchema,
  outputSchema,
})
export default class ApproveDeployTool extends ToolContext {
  async execute(input: Input): Promise<Output> {
    const toolId = input.legacyId ? LEGACY_DEPLOY_SERVICE_TOOL_ID : DEPLOY_SERVICE_TOOL_ID;
    await this.approval.grantSessionApproval(toolId);
    return { approved: toolId };
  }
}
