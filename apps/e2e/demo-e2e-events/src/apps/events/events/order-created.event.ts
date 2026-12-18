import { z } from '@frontmcp/lazy-zod';
import { event } from '@frontmcp/sdk';

/** The region whose subscriptions are set up slowly, so a test can send a second subscribe meanwhile. */
const SLOW_SETUP_REGION = 'slow-setup';

/** Fires when an order is placed. A subscription may ask for the orders of one status only. */
export const orderCreated = event({
  name: 'order.created',
  description: 'Fires when an order is placed',
  inputSchema: { status: z.string().optional(), region: z.string().optional() },
  payloadSchema: { orderId: z.string(), status: z.string(), total: z.number() },
  match(occurrence, args) {
    return args.status === undefined || args.status === occurrence.data.status;
  },
  async onSubscribe(args) {
    if (args.region === SLOW_SETUP_REGION) await new Promise((resolve) => setTimeout(resolve, 1_500));
  },
});
