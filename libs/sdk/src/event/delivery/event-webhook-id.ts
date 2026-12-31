import { base64urlEncode, hmacSha256, randomBytes } from '@frontmcp/utils';

import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';

const ID_BYTES = 18;
const encoder = new TextEncoder();

/** Makes the `webhook-id` of an event on one subscription. */
export type EventWebhookIds = (
  /** One stored anew under the same id is another subscription: its messages get ids of their own. */
  subscription: Pick<EventSubscriptionRecord, 'id' | 'createdAt'>,
  eventId: string,
) => string;

/**
 * Webhook ids derived from the subscription, the event's id and the secret of the subscription store: an event queued
 * again, by this process or another, is sent with the same one, and nobody else can tell which event an id is of. A
 * store without a secret is in memory, so a key of this process does.
 */
export function eventWebhookIds(storeSecret?: string): EventWebhookIds {
  const key = storeSecret === undefined ? randomBytes(32) : encoder.encode(storeSecret);
  return ({ id, createdAt }, eventId) => {
    const message = `events:webhook-id:${JSON.stringify([id, createdAt, eventId])}`;
    return `msg_${base64urlEncode(hmacSha256(key, encoder.encode(message)).subarray(0, ID_BYTES))}`;
  };
}
