/** The longest delay that a timer keeps: a longer one ends at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Runs `run` after `ms`, however long that is, and never for `Infinity`. The function it returns calls it off. */
export function runAfter(ms: number, run: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (left: number) => {
    timer = setTimeout(() => (left > MAX_TIMER_MS ? arm(left - MAX_TIMER_MS) : run()), Math.min(left, MAX_TIMER_MS));
  };
  if (ms !== Number.POSITIVE_INFINITY) arm(ms);
  return () => clearTimeout(timer);
}

/** `answer`, given up with an error of its own after `ms`, or once `signal` fires. */
export async function answerWithin<T>(
  answer: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  errors: { late: () => unknown; aborted: () => unknown },
): Promise<T> {
  let forget: (() => void) | undefined;
  const ended = new Promise<never>((_, reject) => {
    const giveUp = () => reject(errors.aborted());
    const callOff = runAfter(ms, () => reject(errors.late()));
    if (signal?.aborted) giveUp();
    signal?.addEventListener('abort', giveUp, { once: true });
    forget = () => {
      callOff();
      signal?.removeEventListener('abort', giveUp);
    };
  });
  try {
    return await Promise.race([ended, answer]);
  } finally {
    forget?.();
  }
}
