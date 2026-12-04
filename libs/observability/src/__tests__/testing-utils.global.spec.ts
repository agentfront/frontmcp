/**
 * `createTestTracer()` registers its provider globally, so the spans FrontMCP records through the global
 * tracer reach its exporter, as its example shows. It used to keep the provider to itself: a test saw only
 * the spans it started on `tracer`.
 */
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

import { createTestTracer, findSpan, getFinishedSpans } from '../testing';

/** A span as FrontMCP starts one: on the global tracer. */
function recordGlobalSpan(name: string): void {
  trace.getTracer('frontmcp').startSpan(name).end();
}

describe('createTestTracer and the global TracerProvider', () => {
  afterEach(() => {
    trace.disable();
  });

  it('captures spans started on the global tracer, and unregisters on cleanup', async () => {
    const { exporter, cleanup } = createTestTracer();

    recordGlobalSpan('tool get_weather');

    expect(findSpan(getFinishedSpans(exporter), 'tool get_weather')).toBeDefined();

    await cleanup();
    expect(trace.getTracer('frontmcp').startSpan('after').isRecording()).toBe(false);
  });

  it('hands the registration to a later test tracer', async () => {
    const first = createTestTracer();
    const second = createTestTracer();

    recordGlobalSpan('tool second');

    expect(getFinishedSpans(second.exporter).map((span) => span.name)).toEqual(['tool second']);
    expect(getFinishedSpans(first.exporter)).toEqual([]);

    await first.cleanup();
    recordGlobalSpan('tool still-second');
    expect(findSpan(getFinishedSpans(second.exporter), 'tool still-second')).toBeDefined();
    await second.cleanup();
  });

  it('leaves a provider the test registered itself in place', async () => {
    const own = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(own)] }));

    const { tracer, exporter, cleanup } = createTestTracer();
    recordGlobalSpan('tool global');
    tracer.startSpan('local').end();

    expect(getFinishedSpans(own).map((span) => span.name)).toEqual(['tool global']);
    expect(getFinishedSpans(exporter).map((span) => span.name)).toEqual(['local']);

    await cleanup();
    recordGlobalSpan('tool after-cleanup');
    expect(findSpan(getFinishedSpans(own), 'tool after-cleanup')).toBeDefined();
  });
});
