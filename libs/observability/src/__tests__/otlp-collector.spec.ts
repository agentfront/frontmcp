/** What becomes of an export the collector does not take, how large one is, and what is printed about it. */
import { exportAddress, OtlpCollector } from '../otlp';
import { otlpAttributes, otlpText } from '../otlp/otlp-attributes';

const COLLECTOR = 'http://collector:4318';

describe('OtlpCollector', () => {
  let fetchSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let debugSpy: jest.SpyInstance;

  const collectorAt = (endpoint = COLLECTOR, headers: Record<string, string> = {}, timeoutMs?: number) =>
    new OtlpCollector({
      name: 'OtlpSink',
      endpoint,
      path: '/v1/logs',
      headers,
      setting: '`endpoint`',
      payload: 'the logs',
      bodyOf: (records) => JSON.stringify(records),
      timeoutMs,
    });
  const exported = (): string[][] =>
    fetchSpy.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as string[]);

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['http://collector:4318', 'http://collector:4318/v1/logs'],
    ['http://collector:4318//', 'http://collector:4318/v1/logs'],
    ['https://collector.example/otlp/', 'https://collector.example/otlp/v1/logs'],
    ['https://collector.example/otlp?token=abc', 'https://collector.example/otlp/v1/logs?token=abc'],
    ['https://collector.example?token=a/b', 'https://collector.example/v1/logs?token=a/b'],
  ])('sends an export for %s to %s', async (endpoint, address) => {
    await collectorAt(endpoint).send(['one']);

    expect(String(fetchSpy.mock.calls[0][0])).toBe(address);
  });

  it('leaves an address without a path to add, or one that is none, as it is', () => {
    expect(exportAddress('https://collector.example/traces/?token=abc', '')).toBe(
      'https://collector.example/traces/?token=abc',
    );
    expect(exportAddress('collector/', '/v1/logs')).toBe('collector/v1/logs');
  });

  it.each([400, 401, 403, 404, 413, 500, 501])('drops an export that is refused with %i', async (status) => {
    fetchSpy.mockResolvedValue(new Response('no', { status }));

    await expect(collectorAt().send(['one'])).resolves.toEqual({ done: 1 });
    expect(errorSpy).toHaveBeenCalledWith(`[OtlpSink] Export failed: HTTP ${status} (1 entries dropped) — no`);
  });

  it.each([408, 429, 502, 503, 504, 302, 307])('has an export sent again after a %i', async (status) => {
    fetchSpy.mockResolvedValue(new Response(status < 400 ? null : 'later', { status }));

    await expect(collectorAt().send(['one', 'two'])).resolves.toEqual({ done: 0, retryAfterMs: 0 });
    expect(errorSpy.mock.calls.flat().join()).not.toContain('dropped');
  });

  it('has an export sent again when the collector is not reached', async () => {
    fetchSpy.mockRejectedValue(new Error('connection refused'));

    await expect(collectorAt().send(['one'])).resolves.toEqual({ done: 0, retryAfterMs: 0 });
  });

  it.each([
    ['120', 60_000],
    ['7', 7_000],
    ['-3', 0],
    ['soon', 0],
    [new Date(Date.UTC(2026, 0, 1, 0, 0, 20)).toUTCString(), 20_000],
  ])('waits for a Retry-After of %s, up to a minute', async (header, retryAfterMs) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    fetchSpy.mockResolvedValue(new Response('', { status: 429, headers: { 'retry-after': header } }));

    await expect(collectorAt().send(['one'])).resolves.toEqual({ done: 0, retryAfterMs });
  });

  it.each([
    ['http://collector.example.com:4318/key-abcdef', { authorization: 'Bearer abc' }, 1],
    ['http://10.0.0.7:4318', { 'x-key': 'abc' }, 1],
    ['http://collector.example.com:4318', { 'Content-Type': 'application/json' }, 0],
    ['https://collector.example.com', { authorization: 'Bearer abc' }, 0],
    ['http://localhost:4318', { authorization: 'Bearer abc' }, 0],
    ['http://127.0.0.1:4318', { authorization: 'Bearer abc' }, 0],
    ['http://[::1]:4318', { authorization: 'Bearer abc' }, 0],
  ])('warns once when %s gets %j unencrypted', async (endpoint, headers, warnings) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const collector = collectorAt(endpoint, headers as Record<string, string>);
    await collector.send(['one']);
    await collector.send(['two']);

    expect(warn).toHaveBeenCalledTimes(warnings);
    expect(warn.mock.calls.join()).not.toMatch(/abc/);
  });

  it('leaves out only the record that the collector finds too large', async () => {
    const large = 'x'.repeat(500);
    const records = ['a', 'b', 'c', large, 'd', 'e'];
    const taken: string[] = [];
    fetchSpy.mockImplementation(async (_url, init: RequestInit) => {
      const body = String(init.body);
      if (body.length > 300) return new Response('too large', { status: 413 });
      taken.push(...(JSON.parse(body) as string[]));
      return new Response('{}');
    });

    await expect(collectorAt().send(records)).resolves.toEqual({ done: records.length });
    expect(taken).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('gets on by a record at least when the collector finds every export too large', async () => {
    fetchSpy.mockImplementation(async () => new Response('too large', { status: 413 }));

    const { done } = await collectorAt().send(Array.from({ length: 5_000 }, () => 'x'.repeat(200)));

    expect(done).toBeGreaterThan(0);
    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });

  it('sends a backlog in exports of a million characters, ten at most', async () => {
    const records = Array.from({ length: 30 }, () => 'x'.repeat(400_000));

    await expect(collectorAt().send(records)).resolves.toEqual({ done: 20 });
    expect(exported().map(({ length }) => length)).toEqual(Array.from({ length: 10 }, () => 2));
  });

  it('starts no export later than ten seconds after the first', async () => {
    let now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    fetchSpy.mockImplementation(async () => {
      now += 6_000;
      return new Response('{}');
    });

    await expect(collectorAt().send(Array.from({ length: 5 }, () => 'x'.repeat(900_000)))).resolves.toEqual({
      done: 2,
    });
  });

  it.each([
    [undefined, 10_000],
    [2_000, 2_000],
    [60_000, 10_000],
  ])('with a timeout of %s gives an answer %i ms', async (timeoutMs, waited) => {
    jest.useFakeTimers();
    try {
      fetchSpy.mockImplementation(
        (_url, init: RequestInit) =>
          new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
      );
      const sent = collectorAt(COLLECTOR, {}, timeoutMs).send(['one']);
      await jest.advanceTimersByTimeAsync(waited - 1);
      expect(debugSpy).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);

      await expect(sent).resolves.toEqual({ done: 0, retryAfterMs: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads the start of a refusal and gives up on the rest', async () => {
    const cancel = jest.fn();
    let pulls = 0;
    const endless = new ReadableStream({
      pull: (stream) => stream.enqueue(new TextEncoder().encode(`part ${++pulls} `.padEnd(1_024, '.'))),
      cancel,
    });
    fetchSpy.mockResolvedValue(new Response(endless, { status: 400 }));

    await collectorAt().send(['one']);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pulls).toBeLessThan(8);
    expect(errorSpy.mock.calls[0][0]).toMatch(/— part 1 \.+$/);
    expect(errorSpy.mock.calls[0][0].length).toBeLessThan(300);
  });

  it('prints none of a long answer that repeats a key', async () => {
    const key = 'k'.repeat(1_500);
    fetchSpy.mockResolvedValue(new Response(`${key} `.repeat(10), { status: 400 }));

    await collectorAt(COLLECTOR, { 'x-key': key }).send(['one']);

    expect(errorSpy).toHaveBeenCalledWith('[OtlpSink] Export failed: HTTP 400 (1 entries dropped) — ');
  });

  it.each([
    [404, 'Cannot POST /tenants/key-abcdef/v1/logs?token=t-98765'],
    [429, 'key-abcdef has no quota left'],
    [307, ''],
  ])('prints neither path nor query of the address after a %i', async (status, answer) => {
    fetchSpy.mockResolvedValue(new Response(status === 307 ? null : answer, { status }));

    await collectorAt('https://collector/tenants/key-abcdef?token=t-98765').send(['one']);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).not.toMatch(/key-abcdef|t-98765|tenants/);
  });

  it.each([
    ['the start of a key', COLLECTOR, 'unknown key key01234...'],
    ['a part of the decoded address', `${COLLECTOR}/%2B01234567`, 'no route to:01234567-/v1/logs'],
  ])('prints no refusal that repeats %s', async (_name, endpoint, answer) => {
    fetchSpy.mockResolvedValue(new Response(answer, { status: 401 }));

    await collectorAt(endpoint, { 'x-key': 'key0123456789' }).send(['one']);

    const reason = '(not shown: it repeats a part of a configured header or the address)';
    expect(errorSpy).toHaveBeenCalledWith(`[OtlpSink] Export failed: HTTP 401 (1 entries dropped) — ${reason}`);
  });

  it('replaces the decoded address in a refusal', async () => {
    fetchSpy.mockResolvedValue(new Response('no route /+01234567-/v1/logs', { status: 401 }));

    await collectorAt(`${COLLECTOR}/%2B01234567`).send(['one']);

    const reason = 'no route [REDACTED]-/v1/logs';
    expect(errorSpy).toHaveBeenCalledWith(`[OtlpSink] Export failed: HTTP 401 (1 entries dropped) — ${reason}`);
  });
});

describe('the values of an export', () => {
  it('writes a number past the safe integers as a double', () => {
    expect(otlpAttributes({ safe: 9_007_199_254_740_991, large: 1e25 })).toEqual([
      { key: 'safe', value: { intValue: '9007199254740991' } },
      { key: 'large', value: { doubleValue: 1e25 } },
    ]);
  });

  it.each(['NaN', 'Infinity', '-Infinity'])('writes %s as text, for which JSON has no number', (text) => {
    expect(JSON.parse(JSON.stringify(otlpAttributes({ ratio: Number(text) })))).toEqual([
      { key: 'ratio', value: { doubleValue: text } },
    ]);
  });

  it('limits a text, and writes no half character', () => {
    expect(otlpText('x'.repeat(40_000))).toHaveLength(32_768);
    expect(otlpText(`${'x'.repeat(32_767)}😀`)).toBe(`${'x'.repeat(32_767)}\ufffd`);
    expect(otlpText('a\ud800b😀')).toBe('a\ufffdb😀');
  });
});
