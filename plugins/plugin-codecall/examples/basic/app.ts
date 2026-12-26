import { CodeCallPlugin } from '@frontmcp/plugin-codecall';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

const CUSTOMERS: Record<string, string> = { 'C-1': 'Ada', 'C-2': 'Grace' };

@Tool({
  name: 'list_my_tickets',
  description: 'The support tickets assigned to the person who asks',
  inputSchema: {},
  outputSchema: { assignee: z.string(), tickets: z.array(z.object({ id: z.string(), customerId: z.string() })) },
  annotations: { readOnlyHint: true },
})
export class ListMyTickets extends ToolContext {
  async execute() {
    const tickets = [
      { id: 'T-1', customerId: 'C-1' },
      { id: 'T-2', customerId: 'C-2' },
    ];
    // A script's calls have the caller of the request, as any other call
    return { assignee: this.auth.user.sub, tickets };
  }
}

@Tool({
  name: 'get_customer',
  description: 'A customer by id',
  inputSchema: { id: z.string() },
  outputSchema: { id: z.string(), name: z.string() },
  annotations: { readOnlyHint: true },
})
export class GetCustomer extends ToolContext {
  async execute({ id }: { id: string }) {
    return { id, name: CUSTOMERS[id] ?? 'unknown' };
  }
}

@Tool({
  name: 'delete_customer',
  description: 'Delete a customer and all their tickets',
  inputSchema: { id: z.string() },
  outputSchema: { id: z.string(), deleted: z.boolean() },
  annotations: { destructiveHint: true },
  // No script reaches it. A client lists it and calls it by itself.
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
})
export class DeleteCustomer extends ToolContext {
  async execute({ id }: { id: string }) {
    return { id, deleted: true };
  }
}

@App({
  id: 'help-desk',
  name: 'Help Desk',
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
  tools: [ListMyTickets, GetCustomer, DeleteCustomer],
})
export class HelpDeskApp {}
