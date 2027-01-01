import { z } from '@frontmcp/lazy-zod';
import { PublicMcpError, Tool, ToolContext, type CallToolResult } from '@frontmcp/sdk';

const inputSchema = {
  id: z.string().describe('Ticket ID'),
};

/**
 * The CRM keeps no tickets: every lookup fails with `this.fail()` and a public error. A ticket of the partner's tracker
 * (`P-...`) is answered as that tracker does: with an error result under the tracker's own code.
 */
@Tool({
  name: 'tickets-get',
  description: 'Get a support ticket by ID',
  inputSchema,
})
export default class TicketsGetTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>): Promise<CallToolResult> {
    if (input.id.startsWith('P-')) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'The tracker is for partners.' }],
        _meta: { code: 'AUTHORIZATION_REQUIRED' },
      };
    }
    this.fail(new PublicMcpError(`There's no ticket ${input.id}.`, 'NO_TICKET', 404));
  }
}
