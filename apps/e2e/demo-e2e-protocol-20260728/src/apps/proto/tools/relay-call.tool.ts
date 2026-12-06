import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  tool: z.string().describe('The tool to call'),
  args: z.record(z.string(), z.unknown()).describe('Its arguments'),
};

/**
 * Calls a tool with `this.callTool()` and lets its failure through, uncaught. Through `confirm`, its elicitation
 * reaches the client as `input_required`, at any depth of nested calls.
 */
@Tool({
  name: 'relay-call',
  description: 'Calls another tool with this.callTool() and does not catch its failure',
  inputSchema,
})
export default class RelayCallTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>) {
    return this.callTool(input.tool, input.args);
  }
}
