/**
 * A lock whose request the Upstash client sends again, after the answer of the first one was lost. Over the real
 * `@upstash/redis` client with only `fetch` faked.
 */
import CacheUpstashProvider from '../providers/cache-upstash.provider';

describe('a lock whose request the Upstash client sends again', () => {
  const strings = new Map<string, string>();
  let sent: string[];
  let answersLost: number;

  const carryOut = ([name, key, value, ...options]: string[]) => {
    sent.push(name);
    if (name === 'set') {
      if (options.includes('nx') && strings.has(key)) return { result: null };
      strings.set(key, value);
      return { result: 'OK' };
    }
    return { result: strings.get(key) ?? null };
  };

  beforeEach(() => {
    strings.clear();
    sent = [];
    answersLost = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const answers = (JSON.parse(String(init?.body)) as string[][]).map(carryOut);
      if (answersLost-- > 0) throw new TypeError('fetch failed');
      return Response.json(answers);
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('is held by the call that took it, and by no other', async () => {
    const store = new CacheUpstashProvider({ url: 'https://store.invalid', token: 'token-1' });
    answersLost = 1;

    const token = await store.acquireLock('lock:k', 10_000);

    expect(sent).toEqual(['set', 'set', 'get']);
    expect(token).toBe(strings.get('cache:lock:k'));
    await expect(store.acquireLock('lock:k', 10_000)).resolves.toBeUndefined();
  });
});
