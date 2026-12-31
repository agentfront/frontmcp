/**
 * Trusted Markup
 *
 * Explicit markup values for UI template functions. A template result built with {@link html}
 * or wrapped with {@link trustedHtml} is rendered as HTML; a plain string result is escaped instead
 * (unless `escapeStringResults: false`).
 *
 * @packageDocumentation
 */

import { escapeHtml } from '../utils';
import { withoutInsertedScriptUrls, type Span, type TemplateMarkup } from './template-markup';

// Registered symbol so values made by any bundled copy of uipack are recognised; JSON cannot forge it.
const TRUSTED_HTML: unique symbol = Symbol.for('@frontmcp/uipack/trusted-html');

/**
 * Markup a template author vouches for. It renders as HTML and is never escaped again.
 * Create it with {@link html} or {@link trustedHtml}; `String(value)` returns the markup.
 */
export interface TrustedHtml {
  readonly [TRUSTED_HTML]: string;
  toString(): string;
}

/**
 * Mark already-safe markup as trusted. Only pass markup you produced or sanitized yourself —
 * never raw tool output or user input.
 */
export function trustedHtml(markup: string): TrustedHtml {
  const value = String(markup);
  return Object.freeze({ [TRUSTED_HTML]: value, toString: () => value });
}

/** Whether a value was created by {@link html} or {@link trustedHtml}. */
export function isTrustedHtml(value: unknown): value is TrustedHtml {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { [TRUSTED_HTML]?: unknown })[TRUSTED_HTML] === 'string'
  );
}

/** The values within the result of a template, which the template that takes it in checks where they end up. */
const insertedSpans = new WeakMap<TrustedHtml, Span[]>();

function insert(template: TemplateMarkup, value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach((item) => insert(template, item));
  } else if (isTrustedHtml(value)) {
    const start = template.markup.length;
    for (const span of insertedSpans.get(value) ?? []) {
      template.inserted.push({ start: start + span.start, end: start + span.end });
    }
    template.markup += value[TRUSTED_HTML];
  } else if (value !== false) {
    const start = template.markup.length;
    template.markup += escapeHtml(value);
    if (template.markup.length > start) template.inserted.push({ start, end: template.markup.length });
  }
}

/**
 * Tagged template that builds {@link TrustedHtml}.
 *
 * The literal parts are kept as markup. Each interpolated value is HTML-escaped unless it is
 * itself `TrustedHtml`; arrays are joined without a separator and `null`, `undefined` and `false`
 * render nothing. The value of an attribute such as `href` is written as `#` when
 * its parts make a `javascript:` or `vbscript:` URL, unless the template or `TrustedHtml` begins it as one.
 * Always quote attribute values.
 *
 * @example
 * ```typescript
 * html`<ul>${items.map((item) => html`<li>${item.name}</li>`)}</ul>`
 * ```
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): TrustedHtml {
  const template: TemplateMarkup = { markup: '', inserted: [] };
  strings.forEach((literal, index) => {
    template.markup += literal;
    if (index < values.length) insert(template, values[index]);
  });
  const { markup, inserted } = withoutInsertedScriptUrls(template);
  const result = trustedHtml(markup);
  insertedSpans.set(result, inserted);
  return result;
}
