import { EventEmitter } from 'node:events';

import { watchRequestCancellation } from '../request-cancellation';

async function* framesOf(...texts: string[]): AsyncIterable<Uint8Array> {
  for (const text of texts) yield new TextEncoder().encode(text);
}

const hostResponse = (destroyed = false) => Object.assign(new EventEmitter(), { destroyed });

describe('watchRequestCancellation', () => {
  it('aborts when the response of a Node host closes', () => {
    const response = hostResponse();
    const { signal } = watchRequestCancellation(response);
    expect(signal.aborted).toBe(false);

    response.emit('close');

    expect(signal.aborted).toBe(true);
  });

  it("aborts with a signal of the client's own, keeping its reason", () => {
    const reason = new Error('the person pressed stop');
    const cancelled = new AbortController();
    const { signal } = watchRequestCancellation({}, cancelled);

    cancelled.abort(reason);

    expect(signal.reason).toBe(reason);
  });

  it('is aborted from the start for a request its client cancelled already', () => {
    expect(watchRequestCancellation(hostResponse(true)).signal.aborted).toBe(true);
    expect(watchRequestCancellation(undefined, { signal: AbortSignal.abort() }).signal.aborted).toBe(true);
    expect(watchRequestCancellation(undefined).signal.aborted).toBe(false);
  });

  it('stops watching once the request is answered', async () => {
    const response = hostResponse();
    const cancelled = new AbortController();
    const { signal, answered, watch } = watchRequestCancellation(response, cancelled);
    const reader = watch(framesOf('answer'))[Symbol.asyncIterator]();

    answered();
    expect(response.listenerCount('close')).toBe(0);
    response.emit('close');
    cancelled.abort();
    await reader.return?.();

    expect(signal.aborted).toBe(false);
  });

  it('aborts when the reader leaves a streamed answer, and not when it reads on', async () => {
    const { signal, watch } = watchRequestCancellation({});
    const reader = watch(framesOf('first', 'second'))[Symbol.asyncIterator]();

    expect(new TextDecoder().decode((await reader.next()).value)).toBe('first');
    expect(signal.aborted).toBe(false);

    expect(await reader.return?.()).toEqual({ value: undefined, done: true });
    expect(signal.aborted).toBe(true);
    expect(await reader.next()).toEqual({ value: undefined, done: true });
  });
});
