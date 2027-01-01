/** What a Worker's logs and spans look like at the collector, and what is printed when it does not take them. */
import { createTraceState, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, TraceFlags } from '@opentelemetry/api';
import { SamplingDecision, TracerProvider } from '@opentelemetry/sdk-trace';

import { createSinks } from '../logging';
import type { StructuredLogEntry } from '../logging/structured-log.types';
import { registerOtlpTracerProviderFromEnv } from '../otel';
import { RequestSpanProcessor } from '../otel/request-span-processor';
import { RequestExportQueue } from '../otlp';

const VARIABLES = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  'OTEL_EXPORTER_OTLP_TIMEOUT',
  'OTEL_SERVICE_NAME',
  'OTEL_TRACES_SAMPLER',
];

describe('the OTLP export of a request', () => {
  const saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  const request = { name: 'request' };
  let keptAlive: Array<Promise<unknown>>;
  let fetchSpy: jest.SpyInstance;

  const lifetime = { current: () => request, keepAlive: (work: Promise<unknown>) => void keptAlive.push(work) };
  const entry = (message: string): StructuredLogEntry => ({
    timestamp: '2026-03-31T14:00:00.000Z',
    level: 'info',
    severity_number: 9,
    message,
  });
  const sent = (call = 0) => {
    const [url, init] = fetchSpy.mock.calls[call] as [string, RequestInit];
    return { url, headers: init.headers, redirect: init.redirect, body: JSON.parse(String(init.body)) };
  };

  beforeEach(() => {
    VARIABLES.forEach((name) => delete process.env[name]);
    keptAlive = [];
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
  });

  afterEach(() => {
    trace.disable();
    jest.restoreAllMocks();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('sends the log entries of the request together, without a timer', async () => {
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval');
    const [sink] = createSinks([{ type: 'otlp', endpoint: 'http://collector:4318', serviceName: 'desk' }], lifetime);

    sink.write(entry('"logRecords":[]'));
    sink.write(entry('second'));
    await Promise.all(keptAlive);

    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const { url, body, redirect } = sent();
    expect([url, redirect]).toEqual(['http://collector:4318/v1/logs', 'manual']);
    const { resource, scopeLogs } = body.resourceLogs[0];
    expect(resource.attributes).toEqual([{ key: 'service.name', value: { stringValue: 'desk' } }]);
    expect(scopeLogs[0].logRecords.map((record: { body: unknown }) => record.body)).toEqual([
      { stringValue: '"logRecords":[]' },
      { stringValue: 'second' },
    ]);
  });

  it('sends every waiting entry on flush() and close()', async () => {
    const [sink] = createSinks([{ type: 'otlp', endpoint: 'http://collector:4318' }], lifetime);

    sink.write(entry('one'));
    await sink.flush?.();
    sink.write(entry('two'));
    await sink.close?.();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('sends the sampled spans of the request together, to the endpoint and with the headers of the environment', async () => {
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'http://collector:4318//';
    process.env['OTEL_EXPORTER_OTLP_HEADERS'] =
      'x-tenant=desk, authorization=Bearer%20abc=,x-broken=%zz,ignored,=nameless, =also';
    process.env['OTEL_EXPORTER_OTLP_TRACES_HEADERS'] = 'x-tenant=traces';
    process.env['OTEL_SERVICE_NAME'] = 'desk';
    registerOtlpTracerProviderFromEnv(lifetime);

    const tracer = trace.getTracer('frontmcp', '2.0.0');
    const parent = {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: 1,
      isRemote: true,
      traceState: createTraceState('vendor=1'),
    };
    const span = tracer.startSpan(
      'tool order',
      {
        kind: SpanKind.SERVER,
        startTime: [1_790_000_000, 5],
        attributes: { tool: 'order', count: 2, large: 1e21, ratio: 0.5, cached: false, tags: ['a', 'b'] },
        links: [{ context: { traceId: parent.traceId, spanId: '00f067aa0ba902b7', traceFlags: 0 } }],
      },
      trace.setSpanContext(ROOT_CONTEXT, parent),
    );
    span.addEvent('stage.execute.start', { step: 1 }, [1_790_000_000, 7]);
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'refused' });
    span.end([1_790_000_001, 0]);
    tracer.startSpan('second').end();
    await Promise.all(keptAlive);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const { url, headers, redirect, body } = sent();
    expect([url, redirect]).toEqual(['http://collector:4318/v1/traces', 'manual']);
    expect(headers).toEqual({
      'x-tenant': 'traces',
      authorization: 'Bearer abc=',
      'x-broken': '%zz',
      'Content-Type': 'application/json',
    });
    const { resource, scopeSpans } = body.resourceSpans[0];
    expect(resource.attributes).toEqual([{ key: 'service.name', value: { stringValue: 'desk' } }]);
    expect(scopeSpans).toHaveLength(2);
    expect(scopeSpans[0]).toMatchObject({
      scope: { name: 'frontmcp', version: '2.0.0' },
      spans: [
        {
          traceId: parent.traceId,
          spanId: span.spanContext().spanId,
          parentSpanId: parent.spanId,
          traceState: 'vendor=1',
          // Sampled, and the parent is known to be remote
          flags: 0x301,
          name: 'tool order',
          kind: 2,
          startTimeUnixNano: '1790000000000000005',
          endTimeUnixNano: '1790000001000000000',
          attributes: [
            { key: 'tool', value: { stringValue: 'order' } },
            { key: 'count', value: { intValue: '2' } },
            { key: 'large', value: { doubleValue: 1e21 } },
            { key: 'ratio', value: { doubleValue: 0.5 } },
            { key: 'cached', value: { boolValue: false } },
            { key: 'tags', value: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } } },
          ],
          events: [
            {
              name: 'stage.execute.start',
              timeUnixNano: '1790000000000000007',
              attributes: [{ key: 'step', value: { intValue: '1' } }],
            },
          ],
          links: [{ traceId: parent.traceId, spanId: '00f067aa0ba902b7', flags: 0x100, attributes: [] }],
          status: { code: 2, message: 'refused' },
        },
      ],
    });
  });

  it('sends one value for each header the environment names in two spellings', async () => {
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'http://collector:4318';
    process.env['OTEL_EXPORTER_OTLP_HEADERS'] =
      'X-Api-Key=general,X-Tenant=first,x-tenant=second,X-Tenant=desk,content-type=text/plain';
    process.env['OTEL_EXPORTER_OTLP_TRACES_HEADERS'] = 'x-api-key=traces';
    registerOtlpTracerProviderFromEnv(lifetime);

    trace.getTracer('frontmcp').startSpan('order').end();
    await Promise.all(keptAlive);

    expect(Object.fromEntries(new Headers(sent().headers))).toEqual({
      'x-api-key': 'traces',
      'x-tenant': 'desk',
      'content-type': 'application/json',
    });
  });

  it('sends the logs with the content type of the sink, whatever its spelling', async () => {
    const headers = { 'content-type': 'application/json; charset=utf-8', 'x-api-key': 'logs' };
    const [sink] = createSinks([{ type: 'otlp', endpoint: 'http://collector:4318', headers }], lifetime);

    sink.write(entry('one'));
    await sink.flush?.();

    expect(Object.fromEntries(new Headers(sent().headers))).toEqual(headers);
  });

  it('takes the traces endpoint as it is, and sends no span that is not sampled', async () => {
    process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] = 'http://collector:4318/custom';
    process.env['OTEL_TRACES_SAMPLER'] = 'parentbased_always_off';
    registerOtlpTracerProviderFromEnv(lifetime);
    const sampledParent = { traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: TraceFlags.SAMPLED };

    trace.getTracer('frontmcp').startSpan('left out').end();
    trace.getTracer('frontmcp').startSpan('kept', {}, trace.setSpanContext(ROOT_CONTEXT, sampledParent)).end();
    await Promise.all(keptAlive);

    expect(sent().url).toBe('http://collector:4318/custom');
    const names = sent().body.resourceSpans[0].scopeSpans.map(
      ({ spans }: { spans: Array<{ name: string }> }) => spans[0].name,
    );
    expect(names).toEqual(['kept']);
  });

  it('sends no span that is recorded without being sampled', () => {
    const add = jest.spyOn(RequestExportQueue.prototype, 'add');
    const destination = { endpoint: 'http://collector:4318', path: '/v1/traces', headers: {}, setting: 'endpoint' };
    const recordOnly = { shouldSample: () => ({ decision: SamplingDecision.RECORD }), toString: () => 'record only' };
    const provider = new TracerProvider({
      sampler: recordOnly,
      spanProcessors: [new RequestSpanProcessor(destination, 'desk', lifetime)],
    });

    const span = provider.getTracer('frontmcp').startSpan('not sampled');
    expect(span.isRecording()).toBe(true);
    span.end();

    expect(add).not.toHaveBeenCalled();
  });

  it('gives the collector the time the environment sets', async () => {
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'http://collector:4318';
    process.env['OTEL_EXPORTER_OTLP_TIMEOUT'] = '50';
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    fetchSpy.mockImplementation(
      (_url, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    registerOtlpTracerProviderFromEnv(lifetime);

    trace.getTracer('frontmcp').startSpan('slow').end();
    const startedAt = Date.now();
    await Promise.all(keptAlive);

    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it.each(['collector:4318', '127.0.0.1:4318'])('refuses the endpoint %s, which names no scheme', (endpoint) => {
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = endpoint;

    expect(() => registerOtlpTracerProviderFromEnv(lifetime)).toThrow(
      "OTEL_EXPORTER_OTLP_ENDPOINT needs http:// or https:// before the collector's host.",
    );
  });

  it.each([
    [
      'its answer',
      async () => new Response('no such key: k-123456', { status: 401 }),
      'HTTP 401 (1 entries dropped) — no such key: [REDACTED]',
    ],
    [
      'a failed connection',
      async () => Promise.reject(new Error('cannot reach http://ops:pa55word@collector/?token=t-98765')),
      'cannot reach http://ops:[REDACTED]@collector/[REDACTED]',
    ],
  ])('prints %s without the credentials of the collector', async (_failure, answer, expected) => {
    const printed = [
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
      jest.spyOn(console, 'debug').mockImplementation(() => undefined),
    ];
    fetchSpy.mockImplementation(answer);
    const endpoint = 'http://ops:pa55word@collector/?token=t-98765';
    const [sink] = createSinks([{ type: 'otlp', endpoint, headers: { 'x-key': 'k-123456' } }], lifetime);

    sink.write(entry('one'));
    await sink.flush?.();

    const text = printed.flatMap((spy) => spy.mock.calls.flat()).join('\n');
    expect(text).toContain(expected);
    expect(text).not.toMatch(/k-123456|pa55word|t-98765/);
  });
});
