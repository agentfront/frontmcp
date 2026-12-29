import { RUN_LIMIT_MS, RUN_WIND_DOWN_MS } from './background-run.types';

/**
 * Resolves once `running` has settled. A run that is not over `RUN_LIMIT_MS` after `startedAt` is told to `stop`, and
 * is waited for `RUN_WIND_DOWN_MS` longer: code that ignores its signal can't hold the place it runs in.
 *
 * @returns Whether it settled
 */
export async function settledWithinRunLimit(
  running: Promise<void>,
  startedAt: number,
  stop: () => Promise<void>,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => {
    const stopRun = async () => {
      timer = setTimeout(() => resolve(false), RUN_WIND_DOWN_MS);
      await stop().catch(() => undefined);
    };
    timer = setTimeout(() => void stopRun(), Math.max(startedAt + RUN_LIMIT_MS - Date.now(), 0));
  });
  try {
    return await Promise.race([running.then(() => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}
