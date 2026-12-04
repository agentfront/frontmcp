import { z } from '@frontmcp/lazy-zod';
import { CalledToolError, Tool, ToolContext } from '@frontmcp/sdk';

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
      if (!(error instanceof CalledToolError)) throw error;
      return {
        caught: true,
        code: error.code,
        message: error.message,
        innerCode: error.innerCode,
        innerTool: error.innerTool,
        causeMessage: (error.cause as Error).message,
      };
    }
  }
}
