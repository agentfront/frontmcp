import { generateWebhookMessageId, sha256Hex, type NamespacedStorage } from '@frontmcp/utils';

import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';

/** How long the `webhook-id` of an event is found again, at least: a longer `retryWindowMs` keeps it as long. */
export const WEBHOOK_ID_KEPT_SECONDS = 3600;

const KEY_PREFIX = 'message:';

export interface EventWebhookIdOptions {
  /** The storage of the subscription store. */
  storage: Pick<NamespacedStorage, 'get' | 'setIfAbsent'>;
  /** One stored anew under the same id is another subscription: its messages get ids of their own. */
  subscription: Pick<EventSubscriptionRecord, 'id' | 'createdAt'>;
  /** The id its author gave the event; without one it cannot come again, and nothing is stored. */
  eventId: string | undefined;
  /** `events.webhook.delivery.retryWindowMs`. */
  retryWindowMs?: number;
}

/**
 * The random `webhook-id` of one event on one subscription. It is stored before the delivery, so when the event is
 * queued again, by this process or another, it is sent with the same one and a receiver takes it once.
 */
export async function eventWebhookIdOf(options: EventWebhookIdOptions): Promise<string> {
  const { storage, subscription, eventId, retryWindowMs = 0 } = options;
  const newId = generateWebhookMessageId();
  if (eventId === undefined) return newId;
  const message = JSON.stringify([subscription.id, subscription.createdAt, eventId]);
  const key = KEY_PREFIX + sha256Hex(message).slice(0, 40);
  const ttlSeconds = Math.max(WEBHOOK_ID_KEPT_SECONDS, Math.ceil(retryWindowMs / 1000));
  if (await storage.setIfAbsent(key, newId, { ttlSeconds })) return newId;
  return (await storage.get(key)) ?? newId;
}
