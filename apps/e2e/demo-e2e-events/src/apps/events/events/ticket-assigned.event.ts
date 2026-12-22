import { z } from '@frontmcp/lazy-zod';
import { event } from '@frontmcp/sdk';

import { allTicketChanges } from './ticket-updated.event';

/**
 * Fires when a ticket is assigned to the subscriber. The upstream holds the changes of every user: `check()` answers
 * those of the subscription it is called for. `readFor` is that subscription, so a test sees what `check()` was given.
 */
export const ticketAssigned = event({
  name: 'ticket.assigned',
  description: 'Fires when a ticket is assigned to you',
  inputSchema: { queue: z.string() },
  payloadSchema: { ticketId: z.string(), readFor: z.record(z.string(), z.unknown()) },
  // Tests of events/list compare the whole list of the app
  hideFromDiscovery: true,
  async check(args, cursor, limits, subscription) {
    const changes = await allTicketChanges();
    const position = cursor === null ? changes.length : Number(cursor);
    const batch = changes.slice(position, position + (limits?.maxEvents ?? changes.length));
    const mine = batch.filter(
      (change) =>
        change.queue === args.queue &&
        subscription !== undefined &&
        (change.assignee === subscription.subscriber.sub || change.subscriptionId === subscription.id),
    );
    return {
      events: mine.map(({ ticketId }) => ({ data: { ticketId, readFor: { ...subscription } } })),
      cursor: String(position + batch.length),
      hasMore: position + batch.length < changes.length,
    };
  },
});
