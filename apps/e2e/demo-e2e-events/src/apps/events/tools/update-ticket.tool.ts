import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { recordTicketChange } from '../events/ticket-updated.event';

const inputSchema = {
  ticketId: z.string(),
  queue: z.string().default('support'),
  assignee: z.string().optional().describe('The user ticket.assigned reports the change to'),
  subscriptionId: z.string().optional().describe('The one subscription ticket.assigned reports the change to'),
};
type Input = z.infer<z.ZodObject<typeof inputSchema>>;

@Tool({
  name: 'update-ticket',
  description: 'Records a change of a ticket, which ticket.updated reports to the clients that poll it',
  inputSchema,
})
export default class UpdateTicketTool extends ToolContext {
  async execute(change: Input) {
    return { position: await recordTicketChange(change) };
  }
}
