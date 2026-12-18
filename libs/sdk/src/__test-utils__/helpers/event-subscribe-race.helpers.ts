import {
  type EventSubscriptionRecord,
  type EventSubscriptionStore,
} from '../../event/subscription/event-subscription.store';

/** Hold the first two reads of the store until both are made, so two concurrent subscribes both find none. */
export function raceFirstReads(store: EventSubscriptionStore): jest.SpyInstance {
  const read = store.get.bind(store);
  const held: Array<() => void> = [];
  return jest.spyOn(store, 'get').mockImplementation(async (id) => {
    if (held.length < 2) {
      await new Promise<void>((release) => {
        held.push(release);
        if (held.length === 2) held.forEach((releaseHeld) => releaseHeld());
      });
    }
    return read(id);
  });
}

/** Hold the second write of a subscription until what the first stored is `settled`, so the one that loses can adopt it. */
export function holdSecondWriteUntil(
  store: EventSubscriptionStore,
  settled: (stored: EventSubscriptionRecord | undefined) => boolean,
): jest.SpyInstance {
  const write = store.upsert.bind(store);
  let writes = 0;
  return jest.spyOn(store, 'upsert').mockImplementation(async (record, expected) => {
    if (++writes === 2) {
      const deadline = Date.now() + 4000;
      while (!settled(await store.get(record.id))) {
        if (Date.now() > deadline) throw new Error('the first subscription was not set up');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    return write(record, expected);
  });
}
