import { requireOptionalModule } from '@frontmcp/utils';

/**
 * The span of one WAG redemption, as `@opentelemetry/api` gives it.
 * @experimental
 */
export interface WagSpan {
  setAttribute(name: string, value: string | number | boolean | string[]): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
  end(): void;
}

/**
 * Starts the span of a WAG redemption.
 * @experimental
 */
export interface WagTracer {
  startSpan(name: string): WagSpan;
}

/** The OpenTelemetry span status code of a failed operation. */
export const WAG_SPAN_STATUS_ERROR = 2;

const NO_OP_SPAN: WagSpan = { setAttribute: () => undefined, setStatus: () => undefined, end: () => undefined };
const NO_OP_TRACER: WagTracer = { startSpan: () => NO_OP_SPAN };

interface OtelTraceApi {
  trace: { getTracer(name: string): WagTracer };
}

let defaultTracer: WagTracer | undefined;

/** The global OpenTelemetry tracer when `@opentelemetry/api` is installed, else one whose spans do nothing. */
export function defaultWagTracer(): WagTracer {
  if (defaultTracer) return defaultTracer;
  try {
    const api = requireOptionalModule<OtelTraceApi>('@opentelemetry/api', () => require('@opentelemetry/api'));
    const tracer = api.trace.getTracer('frontmcp.auth');
    defaultTracer = { startSpan: (name) => tracer.startSpan(name) };
  } catch {
    defaultTracer = NO_OP_TRACER;
  }
  return defaultTracer;
}
