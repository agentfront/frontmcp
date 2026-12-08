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
  });

  it('registers a global provider that sends each ended span to the OTLP exporter', () => {
    registerOtlpTracerProviderFromEnv();

    trace.getTracer('frontmcp').startSpan('tool get_weather').end();

    expect(exported).toEqual(['tool get_weather']);
  });
});
