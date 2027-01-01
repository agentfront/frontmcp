import { TraceFlags, type SpanContext } from '@opentelemetry/api';
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace';

import { OtlpCollector, RequestExportQueue, type OtlpCollectorOptions, type RequestLifetime } from '../otlp';
import { otlpAttributes, otlpText, otlpTime } from '../otlp/otlp-attributes';

const MAX_SPANS = 2048;
const BATCH_SIZE = 512;
const MAX_WAIT_MS = 5_000;

/** OTLP's bits of `flags` that say whether the context's remote origin is known, and whether it is remote. */
const HAS_IS_REMOTE = 0x100;
const IS_REMOTE = 0x200;

function flagsOf({ traceFlags }: SpanContext, isRemote: boolean | undefined): number {
  return (traceFlags & 0xff) | HAS_IS_REMOTE | (isRemote ? IS_REMOTE : 0);
}

/** A span as an entry of OTLP's `scopeSpans`: what `@opentelemetry/exporter-trace-otlp-http` sends of it. */
function scopeSpanOf(span: ReadableSpan): object {
  const context = span.spanContext();
  return {
    scope: { name: span.instrumentationScope.name, version: span.instrumentationScope.version },
    spans: [
      {
        traceId: context.traceId,
        spanId: context.spanId,
        traceState: context.traceState?.serialize(),
        flags: flagsOf(context, span.parentSpanContext?.isRemote),
        parentSpanId: span.parentSpanContext?.spanId,
        name: otlpText(span.name),
        // OTLP counts the kinds from 1
        kind: span.kind + 1,
        startTimeUnixNano: otlpTime(span.startTime),
        endTimeUnixNano: otlpTime(span.endTime),
        attributes: otlpAttributes(span.attributes),
        droppedAttributesCount: span.droppedAttributesCount,
        events: span.events.map(({ name, time, attributes, droppedAttributesCount }) => ({
          name: otlpText(name),
          timeUnixNano: otlpTime(time),
          attributes: otlpAttributes(attributes),
          droppedAttributesCount,
        })),
        droppedEventsCount: span.droppedEventsCount,
        links: span.links.map(({ context: linked, attributes, droppedAttributesCount }) => ({
          traceId: linked.traceId,
          spanId: linked.spanId,
          traceState: linked.traceState?.serialize(),
          flags: flagsOf(linked, linked.isRemote),
          attributes: otlpAttributes(attributes),
          droppedAttributesCount,
        })),
        droppedLinksCount: span.droppedLinksCount,
        status: { code: span.status.code, message: span.status.message && otlpText(span.status.message) },
      },
    ],
  };
}

/**
 * Sends the spans of each request of a Worker in one export when the request ends. The OpenTelemetry processors export
 * each span in a request of its own, or on a timer that no Worker keeps.
 */
export class RequestSpanProcessor implements SpanProcessor {
  private readonly queue: RequestExportQueue;

  constructor(
    destination: Pick<OtlpCollectorOptions, 'endpoint' | 'path' | 'headers' | 'setting' | 'timeoutMs'>,
    serviceName: string,
    request: RequestLifetime,
  ) {
    const resource = JSON.stringify({ attributes: otlpAttributes({ 'service.name': serviceName }) });
    const collector = new OtlpCollector({
      ...destination,
      name: 'OtlpTraces',
      payload: 'the traces',
      bodyOf: (spans) => `{"resourceSpans":[{"resource":${resource},"scopeSpans":[${spans.join(',')}]}]}`,
    });
    this.queue = new RequestExportQueue({
      name: 'OtlpTraces',
      request,
      send: (spans) => collector.send(spans),
      maxRecords: MAX_SPANS,
      batchSize: BATCH_SIZE,
      maxWaitMs: MAX_WAIT_MS,
    });
  }

  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) === 0) return;
    this.queue.add(JSON.stringify(scopeSpanOf(span)));
  }

  forceFlush(): Promise<void> {
    return this.queue.flush();
  }

  shutdown(): Promise<void> {
    return this.queue.flush();
  }
}
