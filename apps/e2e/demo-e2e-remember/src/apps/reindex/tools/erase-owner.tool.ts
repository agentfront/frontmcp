import { z } from '@frontmcp/lazy-zod';
import { RememberEraserToken } from '@frontmcp/plugin-remember';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'erase-owner',
  description: "An operator's erasure of one session's or one user's memory",
  inputSchema: { sessionId: z.string().optional(), userId: z.string().optional() },
  outputSchema: { erased: z.number() },
})
export default class EraseOwnerTool extends ToolContext {
  async execute({ sessionId, userId }: { sessionId?: string; userId?: string }) {
    const eraser = this.get(RememberEraserToken);
    if (sessionId) return { erased: await eraser.eraseOwner({ sessionId }) };
    if (userId) return { erased: await eraser.eraseOwner({ userId }) };
    this.fail('Name a sessionId or a userId');
  }
}
