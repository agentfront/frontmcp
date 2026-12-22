/** The slots one subscriber may hold: `concurrencyPerSubscriber`, or a quarter of `concurrency`, never more than it. */
export function deliverySlotsPerSubscriber(settings: {
  concurrency: number;
  concurrencyPerSubscriber?: number;
}): number {
  const { concurrency, concurrencyPerSubscriber } = settings;
  return Math.min(concurrency, concurrencyPerSubscriber ?? Math.max(1, Math.ceil(concurrency / 4)));
}
