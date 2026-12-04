import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  id: z.string().describe('Ticket ID'),
};

/** Calls `get-ticket` with `this.callTool()` and reports what its `catch` read of the failure. */
@Tool({
  name: 'summarize-ticket',
  description: 'Calls get-ticket and reports the failure its catch reads',
  inputSchema,
})
export default class SummarizeTicketTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>) {
    try {
      await this.callTool('get-ticket', { id: input.id });
      return { caught: false };
    } catch (error) {
      const original = (error as { originalError?: { code?: string } }).originalError;
      return { caught: true, message: (error as Error).message, code: original?.code };
    }
  }
}
