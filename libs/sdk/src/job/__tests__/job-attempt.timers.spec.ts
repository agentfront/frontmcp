/**
 * A timeout longer than one timer holds (2147483647 ms, about 24.8 days) runs out when it should, not after 1 ms as
 * Node does with a longer delay: a workflow's `timeout` may be 30 days.
 */
import { MAX_JOB_TIMER_MS } from '../../common/metadata/job.metadata';
import { afterDelay, settledWithin } from '../job-attempt';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

describe('a timeout longer than one timer holds', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('afterDelay fires once the whole delay passed', () => {
    const fire = jest.fn();
    afterDelay(THIRTY_DAYS_MS, fire);

    jest.advanceTimersByTime(MAX_JOB_TIMER_MS);
    expect(fire).not.toHaveBeenCalled();
    jest.advanceTimersByTime(THIRTY_DAYS_MS - MAX_JOB_TIMER_MS - 1);
    expect(fire).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it('afterDelay stops when asked, before or after its first timer', () => {
    const fire = jest.fn();
    const stop = afterDelay(THIRTY_DAYS_MS, fire);

    jest.advanceTimersByTime(MAX_JOB_TIMER_MS + 1);
    stop();
    jest.advanceTimersByTime(THIRTY_DAYS_MS);
    expect(fire).not.toHaveBeenCalled();
  });

  it('settledWithin times out at the whole timeout, not at once', async () => {
    const timedOut = (ms: number) => new Error(`timed out after ${ms} ms`);
    const waiting = settledWithin(new Promise<never>(() => undefined), undefined, THIRTY_DAYS_MS, timedOut);
    const outcome = jest.fn();
    waiting.then(outcome, outcome);

    await jest.advanceTimersByTimeAsync(THIRTY_DAYS_MS - 1);
    expect(outcome).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(outcome).toHaveBeenCalledWith(new Error(`timed out after ${THIRTY_DAYS_MS} ms`));
  });

  it('settledWithin with no timeout or 0 waits for the work', async () => {
    await expect(settledWithin(Promise.resolve('done'), undefined, 0, () => new Error('no'))).resolves.toBe('done');
  });
});
