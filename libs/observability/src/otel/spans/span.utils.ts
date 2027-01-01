/**
 * Span utility helpers for creating and managing OTel spans.
 */

import {
  context as otelContext,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';

import { redactSecrets } from '@frontmcp/utils';

import { FrontMcpAttributes, McpAttributes } from '../otel.types';

export const MAX_NAME_CHARACTERS = 200;
const MAX_CALLER_TEXT_CHARACTERS = 4_000;
const MAX_TEXT_CHARACTERS = 32_768;

/** The attributes with a name or URI that a caller sent. */
const CALLER_TEXT_ATTRIBUTES = new Set<string>([
  FrontMcpAttributes.TOOL_NAME,
  FrontMcpAttributes.PROMPT_NAME,
  FrontMcpAttributes.RESOURCE_NAME,
  FrontMcpAttributes.RESOURCE_URI,
  McpAttributes.RESOURCE_URI,
  McpAttributes.COMPONENT_KEY,
]);

/** The start of a text, and its length where that is not all: a copy, so that nothing keeps the whole text. */
export function startOf(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const copy = new TextDecoder().decode(new TextEncoder().encode(text.slice(0, limit)));
  return `${copy}... (${text.length} characters)`;
}

function limitedAttributes(attributes: StartSpanOptions['attributes'] = {}): StartSpanOptions['attributes'] {
  return Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => {
      const limit = CALLER_TEXT_ATTRIBUTES.has(key) ? MAX_CALLER_TEXT_CHARACTERS : MAX_TEXT_CHARACTERS;
      return [key, typeof value === 'string' ? startOf(value, limit) : value];
    }),
  );
}

/**
 * Options for starting a span.
 */
export interface StartSpanOptions {
  /** Span name (follows OTel naming conventions) */
  name: string;

  /** Span kind (default: INTERNAL) */
  kind?: SpanKind;

  /** Span attributes */
  attributes?: Record<string, string | number | boolean>;

  /** Parent OTel context (default: current active context) */
  parentContext?: Context;
}

/**
 * Start a new span using the provided tracer.
 *
 * @returns The new span and the context with the span set as active.
 */
export function startSpan(tracer: Tracer, options: StartSpanOptions): { span: Span; context: Context } {
  const parentCtx = options.parentContext ?? otelContext.active();

  const span = tracer.startSpan(
    startOf(options.name, MAX_NAME_CHARACTERS),
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      attributes: limitedAttributes(options.attributes),
    },
    parentCtx,
  );

  const spanContext = trace.setSpan(parentCtx, span);

  return { span, context: spanContext };
}

/**
 * End a span with success status.
 */
export function endSpanOk(span: Span): void {
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}

/** What a span records of an error. */
export interface SpanFailure {
  name?: string;
  message: string;
  code?: string | number;
  stack?: string;
}

/**
 * Gives a span the status of an error, and an `exception` event unless the error is a text. Texts listed in `redacted`
 * are left out of the message and the stack.
 */
export function failSpan(span: Span, error: SpanFailure | string, redacted: readonly string[] = []): void {
  const shown = (text: unknown) => startOf(redactSecrets(String(text), redacted) as string, MAX_CALLER_TEXT_CHARACTERS);
  const isText = typeof error === 'string';
  const message = shown(isText ? error : (error.message ?? ''));
  span.setStatus({ code: SpanStatusCode.ERROR, message });
  if (isText) return;
  span.recordException({ name: error.name, code: error.code, message, stack: error.stack && shown(error.stack) });
}

/**
 * End a span with error status. Texts listed in `redacted` are left out of the message and the stack.
 */
export function endSpanError(span: Span, error: Error | string, redacted: readonly string[] = []): void {
  failSpan(span, error, redacted);
  span.end();
}

/**
 * Run a function within a span, automatically handling success/error.
 */
export async function withSpan<T>(
  tracer: Tracer,
  options: StartSpanOptions,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const { span, context: spanContext } = startSpan(tracer, options);

  return otelContext.with(spanContext, async () => {
    try {
      const result = await fn(span);
      endSpanOk(span);
      return result;
    } catch (err) {
      endSpanError(span, err instanceof Error ? err : String(err));
      throw err;
    }
  });
}
