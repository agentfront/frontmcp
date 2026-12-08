import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {};
const outputSchema = z.object({ imported: z.boolean() });

/** An app tool named with `codecall.`, which CodeCall never calls: `visibleInListTools` keeps it listed and callable. */
@Tool({
  name: 'codecall.import-users',
  description: 'Imports users (an app tool named like a CodeCall meta-tool, opted into the listing)',
  inputSchema,
  outputSchema,
  codecall: { visibleInListTools: true },
})
export default class CodeCallListedLookalikeTool extends ToolContext {
  async execute(_input: z.infer<z.ZodObject<typeof inputSchema>>): Promise<z.infer<typeof outputSchema>> {
    return { imported: true };
  }
}
