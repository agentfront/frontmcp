/**
 * `registerOtlpTracerProviderFromEnv()`, which the server calls at startup when an OTLP endpoint variable is set:
 * a global provider that hands each span, as it ends, to the OTLP/HTTP exporter, which reads the endpoint from the
 * standard `OTEL_EXPORTER_OTLP_*` variables itself.
 */
import { trace } from '@opentelemetry/api';

import { registerOtlpTracerProviderFromEnv } from '../otel';

const exported: string[] = [];

jest.mock(
  '@opentelemetry/exporter-trace-otlp-http',
  () => ({
    OTLPTraceExporter: class {
      export(spans: Array<{ name: string }>, done: (result: { code: number }) => void) {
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
    delete process.env['OTEL_TRACES_SAMPLER'];
    delete process.env['OTEL_TRACES_SAMPLER_ARG'];
  });

  it('registers a global provider that sends each ended span to the OTLP exporter', () => {
    registerOtlpTracerProviderFromEnv();

    trace.getTracer('frontmcp').startSpan('tool get_weather').end();

    expect(exported).toEqual(['tool get_weather']);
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
