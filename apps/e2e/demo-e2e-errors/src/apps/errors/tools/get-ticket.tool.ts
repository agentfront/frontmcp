import { z } from '@frontmcp/lazy-zod';
import { PublicMcpError, Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  id: z.string().describe('Ticket ID'),
};

/** Fails every lookup with `this.fail()` and a public error: there are no tickets. */
@Tool({
  name: 'get-ticket',
  description: 'Gets a ticket by ID; fails with this.fail() for a ticket that does not exist',
  inputSchema,
})
export default class GetTicketTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>): Promise<{ id: string }> {
    this.fail(new PublicMcpError(`There's no ticket ${input.id}.`, 'NO_TICKET', 404));
  }
}
