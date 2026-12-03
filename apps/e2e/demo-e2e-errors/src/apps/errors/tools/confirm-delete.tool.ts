import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  path: z.string().describe('Path to delete'),
};

/** Asks the client to confirm; this server leaves elicitation off, so the question fails. */
@Tool({
  name: 'confirm-delete',
  description: 'Asks the client to confirm a delete (elicitation is off on this server)',
  inputSchema,
})
export default class ConfirmDeleteTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>) {
    const answer = await this.elicit(`Delete ${input.path}?`, z.object({ confirmed: z.boolean() }));
    return { confirmed: answer.status === 'accept' };
  }
}
