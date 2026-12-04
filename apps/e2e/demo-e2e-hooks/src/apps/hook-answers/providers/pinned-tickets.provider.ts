import { Provider } from '@frontmcp/sdk';

/** Tickets kept in memory by the app: a hook answers for them without running the tool. */
@Provider({ name: 'PinnedTickets' })
export default class PinnedTickets {
  private readonly tickets = new Map([['T-1', { id: 'T-1', status: 'open', internalNote: 'not for the client' }]]);

  find(id: string): { id: string; status: string } | undefined {
    return this.tickets.get(id);
  }
}
