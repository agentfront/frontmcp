import { getEventListeners } from 'node:events';

import { requestCancelledError, untilCancelled } from '../utils/request-cancelled';

describe('untilCancelled', () => {
  it.each([
    ['without a signal', undefined],
    ['with a signal that does not abort', new AbortController().signal],
  ])('gives what the wait gives, or its error, %s', async (_how, signal) => {
    await expect(untilCancelled(signal, async () => 'approved')).resolves.toBe('approved');
    await expect(untilCancelled(signal, () => Promise.reject(new Error('not asked')))).rejects.toThrow('not asked');
    if (signal) expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('ends with REQUEST_CANCELLED once the signal aborts, and does not begin a wait after that', async () => {
    const cancelled = new AbortController();
    const wait = jest.fn(() => new Promise<string>(() => undefined));

    const waiting = untilCancelled(cancelled.signal, wait);
    cancelled.abort();

    await expect(waiting).rejects.toMatchObject({ code: requestCancelledError().code });
    await expect(untilCancelled(cancelled.signal, wait)).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(wait).toHaveBeenCalledTimes(1);
  });
});
