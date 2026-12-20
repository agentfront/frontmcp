/**
 * The cache of decrypted session ids keeps only recent sessions: an id nobody presents again is dropped once
 * its TTL has passed, and the cache never holds more than its cap.
 */
import { TinyTtlCache } from '@frontmcp/auth/schemas';

import { createSessionId } from '../utils/session-id.utils';

let issued = 0;
jest.mock('@frontmcp/auth/schemas', () => ({
  ...jest.requireActual('@frontmcp/auth/schemas'),
  encryptJson: jest.fn(() => `session-${++issued}`),
}));

function sessionCache(): TinyTtlCache<string, unknown> {
  const set = jest.spyOn(TinyTtlCache.prototype, 'set');
  createSessionId('streamable-http', 'token');
  const cache = set.mock.contexts[0] as TinyTtlCache<string, unknown>;
  set.mockRestore();
  return cache;
}

describe('session id cache bounds', () => {
  afterEach(() => jest.useRealTimers());

  it('drops sessions nobody presents again once the cache TTL has passed', () => {
    jest.useFakeTimers();
    const cache = sessionCache();
    for (let n = 0; n < 100; n++) createSessionId('streamable-http', 'token');

    jest.advanceTimersByTime(6000);
    createSessionId('streamable-http', 'token');

    expect(cache.size()).toBe(1);
  });

  it('holds at most 10,000 sessions however many are created within the TTL', () => {
    jest.useFakeTimers();
    const cache = sessionCache();
    for (let n = 0; n < 20_000; n++) createSessionId('streamable-http', 'token');

    expect(cache.size()).toBe(10_000);
  });
});
