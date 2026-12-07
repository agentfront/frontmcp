import { z } from '@frontmcp/lazy-zod';
import { RememberEraserToken } from '@frontmcp/plugin-remember';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'admin-erase-session',
  description: "An operator's erasure of one session's memory, through RememberEraser",
  inputSchema: { sessionId: z.string().min(1) },
  outputSchema: { erased: z.number() },
})
export default class EraseSessionTool extends ToolContext {
  async execute(input: { sessionId: string }) {
    return { erased: await this.get(RememberEraserToken).eraseOwner({ sessionId: input.sessionId }) };
  }
}
