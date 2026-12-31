import { answerWithin, MAX_TIMER_MS, runAfter } from '../timer.utils';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('runAfter', () => {
  it('waits longer than one timer can, and no longer', () => {
    const run = jest.fn();
    runAfter(2 * MAX_TIMER_MS + 1_000, run);

    jest.advanceTimersByTime(2 * MAX_TIMER_MS + 999);
    expect(run).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('is called off, also after its first timer, and sets none for Infinity', () => {
    const run = jest.fn();
    const callOff = runAfter(2 * MAX_TIMER_MS, run);
    jest.advanceTimersByTime(MAX_TIMER_MS + 1);
    callOff();
    runAfter(Number.POSITIVE_INFINITY, run);

    expect(jest.getTimerCount()).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('answerWithin', () => {
  const errors = { late: () => new Error('late'), aborted: () => new Error('left') };

  it('leaves no timer and no listener behind', async () => {
    const { signal } = new AbortController();
    const forget = jest.spyOn(signal, 'removeEventListener');

    await expect(answerWithin(Promise.resolve('yes'), 1_000, signal, errors)).resolves.toBe('yes');
    expect(jest.getTimerCount()).toBe(0);
    expect(forget).toHaveBeenCalledTimes(1);
  });
});
