/**
 * `registerOtlpTracerProviderFromEnv()`, which the server calls at startup when an OTLP endpoint variable is set:
 * a global provider that hands each span, as it ends, to the OTLP/HTTP exporter, which reads the endpoint from the
 * standard `OTEL_EXPORTER_OTLP_*` variables itself.
 */
import { trace } from '@opentelemetry/api';

import { createRequestStore } from '@frontmcp/utils';

import { registerOtlpTracerProviderFromEnv } from '../otel';

const exported: string[] = [];
let onExport: () => void = () => undefined;

jest.mock(
  '@opentelemetry/exporter-trace-otlp-http',
  () => ({
    OTLPTraceExporter: class {
      export(spans: Array<{ name: string }>, done: (result: { code: number }) => void) {
        onExport();
        exported.push(...spans.map((span) => span.name));
        done({ code: 0 });
      }
      shutdown() {
        return Promise.resolve();
      }
    },
  }),
  { virtual: true },
);

describe('registerOtlpTracerProviderFromEnv', () => {
  afterEach(() => {
    trace.disable();
    exported.length = 0;
    onExport = () => undefined;
    delete process.env['OTEL_TRACES_SAMPLER'];
    delete process.env['OTEL_TRACES_SAMPLER_ARG'];
  });

  it('registers a global provider that sends each ended span to the OTLP exporter', () => {
    registerOtlpTracerProviderFromEnv();

    trace.getTracer('frontmcp').startSpan('tool get_weather').end();

    expect(exported).toEqual(['tool get_weather']);
  });

  it('exports outside the request that ended the span, and does not hold on to it', () => {
    const store = createRequestStore<object>();
    onExport = () => seen.push(store.getStore());
    const seen: unknown[] = [];
    registerOtlpTracerProviderFromEnv();

    store.run({ body: 'large' }, () => trace.getTracer('frontmcp').startSpan('tool get_weather').end());

    expect(seen).toEqual([undefined]);
  });

  it.each([
    ['always_off', undefined],
    ['traceidratio', '0'],
    ['parentbased_always_off', undefined],
  ])('exports no root span with OTEL_TRACES_SAMPLER=%s', (sampler, ratio) => {
    process.env['OTEL_TRACES_SAMPLER'] = sampler;
    if (ratio !== undefined) process.env['OTEL_TRACES_SAMPLER_ARG'] = ratio;
    registerOtlpTracerProviderFromEnv();

    trace.getTracer('frontmcp').startSpan('tool get_weather').end();

    expect(exported).toEqual([]);
  });
});
