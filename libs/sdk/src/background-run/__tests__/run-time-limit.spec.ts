import { isPastItsTime, LOST_RUN_MARGIN_MS, RUN_LIMIT_MS, RUN_WIND_DOWN_MS } from '../background-run.types';
import { settledWithinRunLimit } from '../run-time-limit';

describe('settledWithinRunLimit', () => {
  beforeEach(() => jest.useFakeTimers({ now: 1_800_000_000_000 }));
  afterEach(() => jest.useRealTimers());

  it('waits for a run that ends in time, and never stops it', async () => {
    const stop = jest.fn(async () => undefined);
    let end: () => void = () => undefined;
    const settled = settledWithinRunLimit(new Promise((resolve) => (end = resolve)), Date.now(), stop);

    await jest.advanceTimersByTimeAsync(RUN_LIMIT_MS - 1);
    end();
    expect(await settled).toBe(true);
    await jest.advanceTimersByTimeAsync(RUN_LIMIT_MS);

    expect(stop).not.toHaveBeenCalled();
  });

  it('stops a run at its limit, counted from its start, and waits no longer than the wind-down', async () => {
    const stop = jest.fn(async () => Promise.reject(new Error('the store is away')));
    const isSettled = jest.fn();
    const settled = settledWithinRunLimit(new Promise(() => undefined), Date.now() - 60_000, stop).then(isSettled);

    await jest.advanceTimersByTimeAsync(RUN_LIMIT_MS - 60_000 - 1);
    expect(stop).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(RUN_WIND_DOWN_MS - 1);
    expect(isSettled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await settled;

    expect(isSettled).toHaveBeenCalledWith(false);
  });

  it('rejects with the error of the run', async () => {
    const failing = Promise.reject(new Error('the run failed'));
    await expect(settledWithinRunLimit(failing, Date.now(), async () => undefined)).rejects.toThrow('the run failed');
  });
});

describe('isPastItsTime', () => {
  const now = 1_800_000_000_000;

  it.each([
    ['a run without times', {}, false],
    ['a run that may still start', { startBy: now }, false],
    ['a run within the margin after its last start', { startBy: now - LOST_RUN_MARGIN_MS }, false],
    ['a run that never started', { startBy: now - LOST_RUN_MARGIN_MS - 1 }, true],
    ['a started run, whatever its last start was', { startBy: now - 600_000, endsBy: now }, false],
    ['a started run past its end', { startBy: now - 900_000, endsBy: now - LOST_RUN_MARGIN_MS - 1 }, true],
  ])('%s', (_, times, expected) => {
    expect(isPastItsTime(times, now)).toBe(expected);
  });
});
