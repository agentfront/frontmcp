import { sha256Hex } from '@frontmcp/utils';

/** The `webhook-id` of one event on one subscription: the same when it is queued again, so a receiver takes it once. */
export function eventWebhookIdOf(subscriptionId: string, eventId: string): string {
  return `msg_${sha256Hex(`${subscriptionId}\u0000${eventId}`).slice(0, 32)}`;
}
