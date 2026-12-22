import { z } from '@frontmcp/lazy-zod';
import { event } from '@frontmcp/sdk';

/** Fires when an order waits for a person's approval: its deliveries start before the waiting ones of order.created. */
export const approvalNeeded = event({
  name: 'approval.needed',
  description: 'Fires when an order waits for an approval',
  payloadSchema: { orderId: z.string() },
  priority: 'high',
  // For the tests of the order of deliveries, which know its name
  hideFromDiscovery: true,
});
