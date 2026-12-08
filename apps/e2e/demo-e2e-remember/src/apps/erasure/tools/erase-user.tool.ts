import { z } from '@frontmcp/lazy-zod';
import { RememberEraserToken } from '@frontmcp/plugin-remember';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'admin-erase-user',
  description: "An operator's erasure of one user's memory, by user id, issuer and tenant",
  inputSchema: { userId: z.string().min(1), issuer: z.string().optional(), tenant: z.string().optional() },
  outputSchema: { erased: z.number() },
})
export default class EraseUserTool extends ToolContext {
  async execute(input: { userId: string; issuer?: string; tenant?: string }) {
    return { erased: await this.get(RememberEraserToken).eraseOwner(input) };
  }
}
