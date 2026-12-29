import { getRuntimeContext } from '@frontmcp/utils';

const DEFAULT_CONCURRENCY = 16;
/** How many connections of one request Cloudflare lets wait for an answer at a time; it queues the others. */
const CLOUDFLARE_CONNECTIONS = 6;

/**
 * The default of `concurrency`. On a Cloudflare Worker no more than the platform sends at a time: a delivery then waits
 * for its slot, not in the platform's queue, where its timeout would already run.
 */
export function defaultDeliveryConcurrency(): number {
  const { runtime, provider } = getRuntimeContext();
  return runtime === 'edge' && provider === 'cloudflare' ? CLOUDFLARE_CONNECTIONS : DEFAULT_CONCURRENCY;
}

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
