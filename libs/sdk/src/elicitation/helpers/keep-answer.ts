import type { ElicitResult } from '../elicitation.types';
import type { ElicitationStore } from '../store/elicitation.store';

/** How often the answer of a run that goes on is stored again; a store keeps one for five minutes. */
const ANSWER_RENEWAL_MS = 60_000;

/**
 * Keep the answer a run was started with in the store while the run goes on: a request that waits for the result, maybe
 * on another instance, looks for it there. Returns what ends that and deletes the answer.
 */
export function keepAnswer(
  store: ElicitationStore,
  elicitId: string,
  result: ElicitResult<unknown>,
  sessionId: string,
): () => Promise<void> {
  // One at a time: a store that is slower than the interval has none waiting when the run ends
  let renewal: Promise<void> | undefined;
  const renew = async () => {
    try {
      await store.setResolvedResult(elicitId, result, sessionId);
    } catch {
      // The next one tries again
    }
  };
  const timer = setInterval(() => {
    renewal ??= renew().finally(() => {
      renewal = undefined;
    });
  }, ANSWER_RENEWAL_MS);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await renewal;
    await store.deleteResolvedResult(elicitId);
  };
}
