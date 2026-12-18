import { type EventOutbox } from '../../event/delivery/event-outbox';
import {
  type EventSubscriptionRecord,
  type EventSubscriptionStore,
} from '../../event/subscription/event-subscription.store';

/** Store `renewed` as a `terminated` envelope for its id is queued; gives a wait for that envelope to be settled. */
export function renewBeforeTerminatedNotice(
  outbox: EventOutbox,
  store: EventSubscriptionStore,
  renewed: EventSubscriptionRecord,
): () => Promise<void> {
  const enqueue = outbox.enqueue.bind(outbox);
  let queued: Promise<string> | undefined;
  const spy = jest.spyOn(outbox, 'enqueue').mockImplementation(async (delivery) => {
    if (delivery.kind !== 'terminated' || delivery.subscriptionId !== renewed.id) return enqueue(delivery);
    await store.upsert(renewed);
    queued = enqueue(delivery);
    return queued;
  });
  return async () => {
    const deadline = Date.now() + 4000;
    while (!queued || (await outbox.isPending(await queued))) {
      if (Date.now() > deadline) throw new Error('the terminated envelope is still pending');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    spy.mockRestore();
  };
}
