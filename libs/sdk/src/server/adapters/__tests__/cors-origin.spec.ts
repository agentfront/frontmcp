import { corsOriginInTime } from '../host-adapter.shared';

describe('corsOriginInTime()', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const ask = (origin: ReturnType<typeof corsOriginInTime>) => {
    const callback = jest.fn();
    if (typeof origin === 'function') origin('https://desk.example.com', callback);
    return callback;
  };

  it('hands on what the function answers, once, and leaves no timer', () => {
    const failure = new Error('the list cannot be read');
    const callback = ask(
      corsOriginInTime((_origin, answer) => {
        answer(failure);
        answer(null, true);
      }),
    );

    expect(callback.mock.calls).toEqual([[failure, undefined]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('allows no origin once the function took ten seconds, says so, and takes no later answer', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let answerLate: (error: Error | null, isAllowed?: boolean) => void = () => undefined;
    const callback = ask(corsOriginInTime((_origin, answer) => (answerLate = answer)));

    jest.advanceTimersByTime(9_999);
    expect(callback).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    answerLate(null, true);

    expect(callback.mock.calls).toEqual([[null, false]]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('http.cors.origin')]]);
    warn.mockRestore();
  });

  it('lets an error of the function through, and answers nothing later', () => {
    const callback = jest.fn();
    const origin = corsOriginInTime(() => {
      throw new Error('the list cannot be read');
    });

    expect(() => typeof origin === 'function' && origin('https://desk.example.com', callback)).toThrow(
      'the list cannot be read',
    );
    expect(jest.getTimerCount()).toBe(0);
    expect(callback).not.toHaveBeenCalled();
  });

  it('leaves every other origin as it is', () => {
    expect(corsOriginInTime(true)).toBe(true);
    expect(corsOriginInTime(['https://desk.example.com'])).toEqual(['https://desk.example.com']);
  });
});
