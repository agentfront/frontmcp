import { z } from '@frontmcp/lazy-zod';
import { PublicMcpError, Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  id: z.string().describe('Ticket ID'),
};

/** The CRM keeps no tickets: every lookup fails with `this.fail()` and a public error. */
@Tool({
  name: 'tickets-get',
  description: 'Get a support ticket by ID',
  inputSchema,
})
export default class TicketsGetTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>): Promise<{ id: string }> {
    this.fail(new PublicMcpError(`There's no ticket ${input.id}.`, 'NO_TICKET', 404));
  }
}
