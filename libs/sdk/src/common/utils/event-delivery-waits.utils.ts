/** The waits after each attempt where `backoffMs` is not set, so an outage of a few minutes loses no event. */
const DEFAULT_WAITS_MS = [5_000, 20_000, 80_000, 300_000];
/** The longest wait where `backoffMs` is set and `maxBackoffMs` is not. */
export const DEFAULT_MAX_BACKOFF_MS = 60_000;

/** The wait after this many attempts, before its random part: `backoffMs` doubles with each, up to `maxBackoffMs`. */
export function deliveryWaitMs(settings: { backoffMs?: number; maxBackoffMs?: number }, attemptsMade: number): number {
  const { backoffMs, maxBackoffMs } = settings;
  if (backoffMs !== undefined) {
    return Math.min(maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS, backoffMs * 2 ** (attemptsMade - 1));
  }
  const waitMs = DEFAULT_WAITS_MS[Math.min(attemptsMade, DEFAULT_WAITS_MS.length) - 1];
  return Math.min(maxBackoffMs ?? waitMs, waitMs);
}
