import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const outputSchema = z.object({ caller: z.string().nullable() });

@Tool({
  name: 'context-caller',
  description: 'Names the caller the request context holds',
  inputSchema: {},
  outputSchema,
})
export default class ContextCallerTool extends ToolContext {
  async execute(): Promise<z.infer<typeof outputSchema>> {
    return { caller: this.context.authInfo.clientId ?? null };
  }
}
