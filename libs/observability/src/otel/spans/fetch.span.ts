/**
 * Fetch Span — outbound HTTP client instrumentation.
 *
 * Wraps fetch() calls made via FrontMcpContext.fetch() to create
 * client HTTP spans following OTel HTTP semantic conventions.
 */

import { SpanKind, type Context, type Span, type Tracer } from '@opentelemetry/api';

import { HttpAttributes } from '../otel.types';
import { startSpan } from './span.utils';

export interface FetchSpanOptions {
  /** HTTP method */
  method: string;

  /** Full URL; the span records it as {@link spanUrlOf} writes it */
  url: string;

  /** Parent OTel context */
  parentContext?: Context;
}

const REDACTED = 'REDACTED';

/**
 * The `url.full` of a request: its URL without fragment, with `REDACTED` for the user name, the password and each query
 * value. A text that is no URL is cut where one of them could begin.
 */
export function spanUrlOf(url: string): string {
  if (!URL.canParse(url)) return url.slice(url.lastIndexOf('@') + 1).split(/[?#]/, 1)[0];
  const parsed = new URL(url);
  if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) return url;
  if (parsed.username) parsed.username = REDACTED;
  if (parsed.password) parsed.password = REDACTED;
  parsed.search = parsed.search.replace(/([?&])([^=&]*)(=?)[^&]*/g, (_entry, separator, name, equals) =>
    equals ? `${separator}${name}=${REDACTED}` : `${separator}${name && REDACTED}`,
  );
  parsed.hash = '';
  return parsed.href;
}

/** A shorter user name or query value, such as `reports` or `asc`, is a word that error messages use. */
const MIN_QUOTED_LENGTH = 8;

/** What {@link spanUrlOf} leaves out of a URL, in the forms the error of a failed request can quote it. */
export function redactedPartsOf(url: string): string[] {
  if (spanUrlOf(url) === url) return [];
  if (!URL.canParse(url)) return [url];
  const { href, username, password, searchParams } = new URL(url);
  const values = [...searchParams].map(([name, value]) => value || name);
  return [url, href, password, ...[username, ...values].filter((part) => part.length >= MIN_QUOTED_LENGTH)];
}

/**
 * Start an outbound HTTP client span.
 *
 * Span name follows OTel convention: "{method}"
 */
export function startFetchSpan(tracer: Tracer, options: FetchSpanOptions): { span: Span; context: Context } {
  return startSpan(tracer, {
    name: options.method.toUpperCase(),
    kind: SpanKind.CLIENT,
    attributes: {
      [HttpAttributes.METHOD]: options.method.toUpperCase(),
      [HttpAttributes.URL_FULL]: spanUrlOf(options.url),
    },
    parentContext: options.parentContext,
  });
}

/**
 * Set the response status on a fetch span.
 */
export function setFetchResponseStatus(span: Span, statusCode: number): void {
  span.setAttribute(HttpAttributes.STATUS_CODE, statusCode);
}
