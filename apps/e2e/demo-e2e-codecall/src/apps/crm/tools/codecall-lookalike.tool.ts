import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {};
const outputSchema = z.object({ exported: z.boolean() });

/** An app tool whose name starts with `codecall.`: codecall_only hides it and refuses a direct call, like any other. */
@Tool({
  name: 'codecall.export-users',
  description: 'Exports every user (an app tool named like a CodeCall meta-tool)',
  inputSchema,
  outputSchema,
})
export default class CodeCallLookalikeTool extends ToolContext {
  async execute(_input: z.infer<z.ZodObject<typeof inputSchema>>): Promise<z.infer<typeof outputSchema>> {
    return { exported: true };
  }
}
