import { SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

/** Registered when this module loads, before the server starts, so observability records into this exporter. */
const exporter = new InMemorySpanExporter();
trace.setGlobalTracerProvider(
  new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })] }),
);

/** The status of each finished span with this name: 'error' or 'ok'. */
export function finishedSpanStatuses(name: string): string[] {
  return exporter
    .getFinishedSpans()
    .filter((span) => span.name === name)
    .map((span) => (span.status.code === SpanStatusCode.ERROR ? 'error' : 'ok'));
}
