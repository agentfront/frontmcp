/**
 * The "no TracerProvider configured" warning (#766) asked whether the global provider's
 * constructor was named ProxyTracerProvider, which it always is, registered or not.
 */
import * as api from '@opentelemetry/api';
import * as sdkTrace from '@opentelemetry/sdk-trace';
import { InMemorySpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';

import { hasRegisteredTracerProvider, registerExportingTracerProvider } from '../tracer-provider.utils';

describe('hasRegisteredTracerProvider', () => {
  afterEach(() => {
    api.trace.disable();
  });

  it('is false when nothing is registered', () => {
    expect(hasRegisteredTracerProvider(api)).toBe(false);
  });

  it('is true once a provider is registered globally', () => {
    api.trace.setGlobalTracerProvider(new TracerProvider());

    expect(hasRegisteredTracerProvider(api)).toBe(true);
  });
});

describe('registerExportingTracerProvider', () => {
  afterEach(() => {
    api.trace.disable();
  });

  it('registers a provider that exports each span as it ends, on @opentelemetry/sdk-trace', () => {
    const exporter = new InMemorySpanExporter();

    registerExportingTracerProvider(api, sdkTrace as Parameters<typeof registerExportingTracerProvider>[1], exporter);
    api.trace.getTracer('test').startSpan('checked').end();

    expect(hasRegisteredTracerProvider(api)).toBe(true);
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(['checked']);
  });

  it('samples with the sampler it is given', () => {
    const exporter = new InMemorySpanExporter();

    registerExportingTracerProvider(
      api,
      sdkTrace as Parameters<typeof registerExportingTracerProvider>[1],
      exporter,
      new sdkTrace.AlwaysOffSampler(),
    );
    api.trace.getTracer('test').startSpan('dropped').end();

    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});
