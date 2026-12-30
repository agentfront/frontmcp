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
import { decodeAttributeValue, isScriptUrl, URL_ATTRIBUTES } from './sanitize-html';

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

function interpolate(value: unknown): string {
  if (isTrustedHtml(value)) return value[TRUSTED_HTML];
  if (Array.isArray(value)) return value.map(interpolate).join('');
  if (value === false) return '';
  return escapeHtml(value);
}

/** The value of a URL attribute that the template is writing. */
interface OpenUrlValue {
  /** The markup of the value so far. */
  markup: string;
  /** The quote that ends it; whitespace or `>` ends one without. */
  quote: string | undefined;
  /** What the author wrote or trusted before the first other value. */
  authored: string | undefined;
}

/** Whether `markup` ends in the name of a URL attribute and `=`. */
function endsWithUrlAttribute(markup: string): boolean {
  const assigned = markup.trimEnd();
  if (!assigned.endsWith('=')) return false;
  const beforeEquals = assigned.slice(0, -1).trimEnd();
  let nameStart = beforeEquals.length;
  while (nameStart > 0 && !/[\s"'/]/.test(beforeEquals[nameStart - 1])) nameStart--;
  return URL_ATTRIBUTES.has(beforeEquals.slice(nameStart).toLowerCase());
}

/** Where a URL attribute's value that is still open at the end of `literal` starts, as in `<a href="/docs/${page}">`. */
function startOfUrlValue(literal: string): number | undefined {
  const lastQuote = Math.max(literal.lastIndexOf('"'), literal.lastIndexOf("'"));
  if (lastQuote !== -1 && endsWithUrlAttribute(literal.slice(0, lastQuote))) return lastQuote + 1;
  let start = literal.length;
  while (start > 0 && !/[\s"'=>]/.test(literal[start - 1])) start--;
  return endsWithUrlAttribute(literal.slice(0, start)) ? start : undefined;
}

/** The value as it is, or `#` for a script URL that the author did not write or trust as one. */
function checkedUrlValue({ markup, authored }: OpenUrlValue): string {
  if (authored === undefined || isScriptUrl(decodeAttributeValue(authored))) return markup;
  return isScriptUrl(decodeAttributeValue(markup)) ? '#' : markup;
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
  let markup = '';
  let url: OpenUrlValue | undefined;
  strings.forEach((part, index) => {
    let literal = part;
    const isLast = index === values.length;
    if (url) {
      const end = url.quote ? literal.indexOf(url.quote) : literal.search(/[\s>]/);
      url.markup += end === -1 ? literal : literal.slice(0, end);
      literal = end === -1 ? '' : literal.slice(end);
      if (end !== -1 || isLast) {
        markup += checkedUrlValue(url);
        url = undefined;
      }
    }
    const urlStart = url || isLast ? undefined : startOfUrlValue(literal);
    if (urlStart !== undefined) {
      const before = literal[urlStart - 1];
      const quote = before === '"' || before === "'" ? before : undefined;
      url = { markup: literal.slice(urlStart), quote, authored: undefined };
      literal = literal.slice(0, urlStart);
    }
    markup += literal;
    if (isLast) return;
    const value = values[index];
    if (url) {
      if (!isTrustedHtml(value)) url.authored ??= url.markup;
      url.markup += interpolate(value);
    } else {
      markup += interpolate(value);
    }
  });
  return trustedHtml(markup);
}
