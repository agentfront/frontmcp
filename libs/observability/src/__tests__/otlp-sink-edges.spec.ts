import { OtlpSink } from '../logging/sinks/otlp.sink';
import type { StructuredLogEntry } from '../logging/structured-log.types';

function makeEntry(overrides?: Partial<StructuredLogEntry>): StructuredLogEntry {
  return {
    timestamp: '2026-03-31T14:00:00.000Z',
    level: 'info',
    severity_number: 9,
    message: 'test message',
    ...overrides,
  };
}

/** The messages of each export. */
function messagesOf(fetchSpy: jest.SpyInstance): string[][] {
  return fetchSpy.mock.calls.map(([, init]) =>
    JSON.parse(init.body).resourceLogs[0].scopeLogs[0].logRecords.map(
      (record: { body: { stringValue: string } }) => record.body.stringValue,
    ),
  );
}

describe('OtlpSink (edges)', () => {
  let fetchSpy: jest.SpyInstance;
  let consoleErrSpy: jest.SpyInstance;
  let consoleDbgSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    consoleErrSpy = jest.spyOn(console, 'error').mockImplementation();
    consoleDbgSpy = jest.spyOn(console, 'debug').mockImplementation();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    consoleErrSpy.mockRestore();
    consoleDbgSpy.mockRestore();
  });

  it('starts a flush timer when flushIntervalMs > 0 and unrefs it', () => {
    jest.useFakeTimers();
    try {
      const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 1000 });
      // The timer is unref'd internally; make sure no exceptions on construction
      expect(sink).toBeDefined();
      // Cleanup without awaiting fetch
      jest.clearAllTimers();
    } finally {
      jest.useRealTimers();
    }
  });

  it('falls back to OTEL_SERVICE_NAME env var when no serviceName is provided', async () => {
    const prev = process.env['OTEL_SERVICE_NAME'];
    process.env['OTEL_SERVICE_NAME'] = 'env-svc';
    try {
      const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
      sink.write(makeEntry());
      await sink.flush();
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const svc = body.resourceLogs[0].resource.attributes.find((a: { key: string }) => a.key === 'service.name');
      expect(svc.value.stringValue).toBe('env-svc');
    } finally {
      if (prev === undefined) delete process.env['OTEL_SERVICE_NAME'];
      else process.env['OTEL_SERVICE_NAME'] = prev;
    }
  });

  it('falls back to "frontmcp-server" when no env var or option', async () => {
    const prev = process.env['OTEL_SERVICE_NAME'];
    delete process.env['OTEL_SERVICE_NAME'];
    try {
      const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
      sink.write(makeEntry());
      await sink.flush();
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const svc = body.resourceLogs[0].resource.attributes.find((a: { key: string }) => a.key === 'service.name');
      expect(svc.value.stringValue).toBe('frontmcp-server');
    } finally {
      if (prev !== undefined) process.env['OTEL_SERVICE_NAME'] = prev;
    }
  });

  it('logs and requeues entries when fetch returns non-ok response', async () => {
    fetchSpy.mockResolvedValue(new Response('rate limited', { status: 429 }));
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry());
    await sink.flush();
    expect(consoleErrSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 429'));
    // Verify entry was requeued
    expect((sink as unknown as { batch: unknown[] }).batch).toHaveLength(1);
  });

  it('handles non-ok response when body.text() also fails', async () => {
    const failingResponse = {
      ok: false,
      status: 500,
      text: () => Promise.reject(new Error('cannot read body')),
    };
    fetchSpy.mockResolvedValue(failingResponse as unknown as Response);
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry());
    await sink.flush();
    expect(consoleErrSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 500'));
  });

  it('logs and requeues entries when fetch throws an Error', async () => {
    fetchSpy.mockRejectedValue(new Error('connection refused'));
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry());
    sink.write(makeEntry({ message: 'second' }));
    await sink.flush();
    expect(consoleDbgSpy).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
    expect((sink as unknown as { batch: unknown[] }).batch).toHaveLength(2);
  });

  it('logs the raw value when fetch throws a non-Error', async () => {
    fetchSpy.mockRejectedValue('weird-string');
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry());
    await sink.flush();
    expect(consoleDbgSpy).toHaveBeenCalledWith(expect.stringContaining('weird-string'));
  });

  it('drops oldest entries when batch exceeds maxQueueSize', async () => {
    const sink = new OtlpSink({
      endpoint: 'http://localhost:4318',
      flushIntervalMs: 0,
      maxQueueSize: 3,
      batchSize: 100, // prevent auto-flush
    });
    for (let i = 0; i < 5; i++) {
      sink.write(makeEntry({ message: `m${i}` }));
    }
    await sink.flush();
    expect(messagesOf(fetchSpy)).toEqual([['m2', 'm3', 'm4']]);
  });

  it.each([408, 429, 502, 503, 504])('sends an export again after the answer %i', async (status) => {
    fetchSpy.mockResolvedValueOnce(new Response('later', { status }));
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry({ message: 'first' }));
    await sink.flush();
    sink.write(makeEntry({ message: 'second' }));
    await sink.flush();
    expect(messagesOf(fetchSpy)).toEqual([['first'], ['first', 'second']]);
  });

  it.each([400, 401, 413, 500])('drops an export after the answer %i, and names it', async (status) => {
    fetchSpy.mockResolvedValueOnce(new Response('no', { status }));
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry({ message: 'first' }));
    await sink.flush();
    sink.write(makeEntry({ message: 'second' }));
    await sink.flush();
    expect(messagesOf(fetchSpy)).toEqual([['first'], ['second']]);
    expect(consoleErrSpy.mock.calls).toEqual([[`[OtlpSink] Export failed: HTTP ${status} (1 entries dropped) — no`]]);
  });

  it('sends only the entries again that the collector has not taken', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', batchSize: 1_000, flushIntervalMs: 0 });
    const messages = Array.from({ length: 40 }, (_, index) => `${index} `.padEnd(30_000, '.'));
    messages.forEach((message) => sink.write(makeEntry({ message })));
    fetchSpy.mockResolvedValueOnce(new Response('{}')).mockResolvedValueOnce(new Response('', { status: 503 }));
    await sink.flush();
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await sink.flush();

    const [first, , again] = messagesOf(fetchSpy);
    expect([...first, ...again]).toEqual(messages);
  });

  it.each([
    ['5 seconds', undefined, 5_000],
    ['the later time of Retry-After in seconds', '20', 20_000],
    ['the later time of Retry-After as a date', 'Tue, 31 Mar 2026 14:00:30 GMT', 30_000],
    ['60 seconds at most', '3600', 60_000],
  ])('waits after an answer that asks for it: %s', async (_name, retryAfter, wait) => {
    const start = Date.parse('2026-03-31T14:00:00.000Z');
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const headers = retryAfter ? { 'retry-after': retryAfter } : undefined;
    fetchSpy.mockResolvedValueOnce(new Response('later', { status: 503, headers }));
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0, batchSize: 1 });
    sink.write(makeEntry({ message: 'first' }));
    await new Promise((resolve) => setImmediate(resolve));
    now.mockReturnValue(start + wait - 1);
    sink.write(makeEntry({ message: 'second' }));
    expect(messagesOf(fetchSpy)).toEqual([['first']]);
    now.mockReturnValue(start + wait);
    sink.write(makeEntry({ message: 'third' }));
    now.mockRestore();
    expect(messagesOf(fetchSpy)).toEqual([['first'], ['first', 'second', 'third']]);
  });

  it('exports up to 128 attributes of an entry, and the number of the others', async () => {
    const attributes = Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`a${index}`, index]));
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry({ attributes }));
    await sink.flush();
    const [record] = JSON.parse(fetchSpy.mock.calls[0][1].body).resourceLogs[0].scopeLogs[0].logRecords;
    const keys = record.attributes.map(({ key }: { key: string }) => key);
    expect(keys.filter((key: string) => key in attributes)).toEqual(Object.keys(attributes).slice(0, 128));
    expect(record.droppedAttributesCount).toBe(2);
  });

  it('exports at most 32,768 characters of a text', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry({ message: 'm'.repeat(40_000) }));
    await sink.flush();
    expect(messagesOf(fetchSpy)).toEqual([['m'.repeat(32_768)]]);
  });

  it('encodes elapsed_ms as a double when not an integer', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry({ elapsed_ms: 1.5 }));
    await sink.flush();
    const attrs = JSON.parse(fetchSpy.mock.calls[0][1].body).resourceLogs[0].scopeLogs[0].logRecords[0].attributes;
    const elapsed = attrs.find((a: { key: string }) => a.key === 'elapsed_ms');
    expect(elapsed?.value.doubleValue).toBe(1.5);
  });

  it('includes error.id when error.error_id is set', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(
      makeEntry({
        error: { type: 'E', message: 'm', error_id: 'err-12345' },
      }),
    );
    await sink.flush();
    const attrs = JSON.parse(fetchSpy.mock.calls[0][1].body).resourceLogs[0].scopeLogs[0].logRecords[0].attributes;
    expect(attrs.find((a: { key: string }) => a.key === 'error.id')?.value.stringValue).toBe('err-12345');
  });

  it('skips null/undefined user attribute values', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(
      makeEntry({
        attributes: { keep: 'x', drop1: null, drop2: undefined } as unknown as Record<string, unknown>,
      }),
    );
    await sink.flush();
    const attrs = JSON.parse(fetchSpy.mock.calls[0][1].body).resourceLogs[0].scopeLogs[0].logRecords[0].attributes;
    expect(attrs.find((a: { key: string }) => a.key === 'keep')).toBeDefined();
    expect(attrs.find((a: { key: string }) => a.key === 'drop1')).toBeUndefined();
    expect(attrs.find((a: { key: string }) => a.key === 'drop2')).toBeUndefined();
  });

  it('encodes float user attribute values as doubleValue', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry({ attributes: { ratio: 0.42 } }));
    await sink.flush();
    const attrs = JSON.parse(fetchSpy.mock.calls[0][1].body).resourceLogs[0].scopeLogs[0].logRecords[0].attributes;
    expect(attrs.find((a: { key: string }) => a.key === 'ratio')?.value.doubleValue).toBe(0.42);
  });

  it('JSON-stringifies object/array user attribute values', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 0 });
    sink.write(makeEntry({ attributes: { meta: { a: 1, b: [2, 3] } } }));
    await sink.flush();
    const attrs = JSON.parse(fetchSpy.mock.calls[0][1].body).resourceLogs[0].scopeLogs[0].logRecords[0].attributes;
    const meta = attrs.find((a: { key: string }) => a.key === 'meta');
    expect(meta?.value.stringValue).toBe(JSON.stringify({ a: 1, b: [2, 3] }));
  });

  it('close() clears the flush timer and flushes pending entries', async () => {
    const sink = new OtlpSink({ endpoint: 'http://localhost:4318', flushIntervalMs: 1000 });
    sink.write(makeEntry());
    await sink.close();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // Calling close again should be safe (timer already cleared)
    await sink.close();
  });
});
