import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** Asks the user to confirm a deploy before it starts. */
@Tool({ name: 'deploys-confirm', description: 'Ask the user to confirm a deploy', inputSchema: {} })
export default class DeploysConfirmTool extends ToolContext {
  async execute(): Promise<{ confirmed: boolean }> {
    const answer = await this.elicit('Deploy to production?', z.object({ ok: z.boolean() }));
    return { confirmed: answer.status === 'accept' && answer.content?.ok === true };
  }
}
