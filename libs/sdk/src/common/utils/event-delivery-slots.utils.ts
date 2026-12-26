/** The slots one subscriber may hold: `concurrencyPerSubscriber`, or a quarter of `concurrency`, never more than it. */
export function deliverySlotsPerSubscriber(settings: {
  concurrency: number;
  concurrencyPerSubscriber?: number;
}): number {
  const { concurrency, concurrencyPerSubscriber } = settings;
  return Math.min(concurrency, concurrencyPerSubscriber ?? Math.max(1, Math.ceil(concurrency / 4)));
}

/** The slots all failing subscriptions share: those of one subscriber, at most a quarter of `concurrency`, at least 1. */
export function deliverySlotsOfFailing(settings: { concurrency: number; concurrencyPerSubscriber?: number }): number {
  return Math.min(deliverySlotsPerSubscriber(settings), Math.max(1, Math.floor(settings.concurrency / 4)));
}
