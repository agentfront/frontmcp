import { decodeAttributeValue, isScriptUrl, RAW_TEXT_END, URL_ATTRIBUTES } from './sanitize-html';

/** From the index `start` up to `end`. */
interface Span {
  start: number;
  end: number;
}

/** Markup, and the spans of it that are values the author of the template neither wrote nor trusted, in their order. */
export interface TemplateMarkup {
  markup: string;
  inserted: Span[];
}

interface Reading {
  /** Whether the markup begins inside a tag, as the attributes that one template writes for another do. */
  isInTag: boolean;
  /** Whether the content of elements such as `<title>` is text. Within `<svg>` and `<math>` it is markup. */
  hasRawText: boolean;
  /** Whether `<![CDATA[` begins a section, as within `<svg>` and `<math>`, or a comment that ends at `>`. */
  hasCdata: boolean;
}

const EITHER = [true, false];

/** The ways a parser can read a template, whose place in the page is not known. */
const READINGS: Reading[] = EITHER.flatMap((isInTag) =>
  EITHER.flatMap((hasRawText) => EITHER.map((hasCdata) => ({ isInTag, hasRawText, hasCdata }))),
);

const TAG_START = /<\/?[A-Za-z][^\t\n\f\r />]*/y;
const BETWEEN_ATTRIBUTES = /[\t\n\f\r /]*/y;
const ATTRIBUTE_NAME = /[^>][^\t\n\f\r />=]*/y;
const WHITESPACE = /[\t\n\f\r ]*/y;
const UNQUOTED_VALUE = /[^\t\n\f\r >]*/y;
const COMMENT_END = /--!?>/g;

/**
 * The markup with `#` for each URL that an inserted value made a script: the value of an attribute such as `href` with
 * an inserted span in it, unless what stands before that span is a script URL already.
 */
export function withoutInsertedScriptUrls(template: TemplateMarkup): string {
  let checked = template;
  let scripts = insertedScriptsOf(checked);
  // What is left can read differently once a value is gone
  while (scripts.length > 0) {
    checked = withoutValues(checked, scripts);
    scripts = insertedScriptsOf(checked);
  }
  return checked.markup;
}

function insertedScriptsOf(template: TemplateMarkup): Span[] {
  if (template.inserted.length === 0) return [];
  const hasSections = template.markup.includes('<![CDATA[');
  return READINGS.filter(({ hasCdata }) => hasSections || !hasCdata)
    .flatMap((reading) => urlValuesOf(template.markup, reading))
    .filter((value) => isInsertedScript(template, value))
    .sort((one, other) => one.start - other.start);
}

function isInsertedScript({ markup, inserted }: TemplateMarkup, value: Span): boolean {
  const first = inserted[firstEndingAfter(inserted, value.start)];
  if (!first || first.start >= value.end) return false;
  const authored = markup.slice(value.start, Math.max(value.start, first.start));
  return (
    !isScriptUrl(decodeAttributeValue(authored)) &&
    isScriptUrl(decodeAttributeValue(markup.slice(value.start, value.end)))
  );
}

/** The template with `#` for each of `values`, which are in the order of their starts. */
function withoutValues(template: TemplateMarkup, values: Span[]): TemplateMarkup {
  const result: TemplateMarkup = { markup: '', inserted: [] };
  let read = 0;
  let next = 0;
  const copyUntil = (end: number) => {
    for (; next < template.inserted.length && template.inserted[next].start < end; next++) {
      const span = template.inserted[next];
      const start = Math.max(span.start, read);
      const stop = Math.min(span.end, end);
      const shift = result.markup.length - read;
      if (stop > start) result.inserted.push({ start: start + shift, end: stop + shift });
      if (span.end > end) break;
    }
    result.markup += template.markup.slice(read, end);
    read = end;
  };
  for (const { start, end } of values) {
    if (start >= read) {
      copyUntil(start);
      result.markup += '#';
    }
    read = Math.max(read, end);
  }
  copyUntil(template.markup.length);
  return result;
}

function firstEndingAfter(spans: Span[], index: number): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle].end > index) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** The values of the URL attributes in `markup`, by the tokenizer rules of HTML. */
function urlValuesOf(markup: string, { isInTag, hasRawText, hasCdata }: Reading): Span[] {
  const values: Span[] = [];
  let index = isInTag ? readAttributes(markup, 0, values) : 0;
  while ((index = markup.indexOf('<', index)) !== -1) {
    const tag = matchAt(TAG_START, markup, index);
    if (tag) {
      index = readAttributes(markup, index + tag.length, values);
      const rawTextEnd = hasRawText ? rawTextEndOf(tag.slice(1).toLowerCase()) : undefined;
      if (rawTextEnd) index = indexOfMatch(rawTextEnd, markup, index);
    } else if (markup.startsWith('<!--', index)) {
      index = indexOfMatch(COMMENT_END, markup, index + 2);
    } else if (hasCdata && markup.startsWith('<![CDATA[', index)) {
      index = endOf(markup, ']]>', index);
    } else {
      index = /[!?/]/.test(markup[index + 1] ?? '') ? endOf(markup, '>', index) : index + 1;
    }
  }
  return values;
}

/** Reads the attributes from `start` on; answers the index after the `>` that ends their tag. */
function readAttributes(markup: string, start: number, values: Span[]): number {
  let index = start;
  while (index < markup.length) {
    index += matchAt(BETWEEN_ATTRIBUTES, markup, index).length;
    if (markup[index] === '>') return index + 1;
    const name = matchAt(ATTRIBUTE_NAME, markup, index);
    index += name.length;
    const equals = index + matchAt(WHITESPACE, markup, index).length;
    if (markup[equals] !== '=') continue;
    index = equals + 1;
    index += matchAt(WHITESPACE, markup, index).length;
    const quote = markup[index] === '"' || markup[index] === "'" ? markup[index] : undefined;
    const valueStart = quote ? index + 1 : index;
    index = quote ? endOf(markup, quote, valueStart) : index + matchAt(UNQUOTED_VALUE, markup, index).length;
    if (URL_ATTRIBUTES.has(name.toLowerCase())) values.push({ start: valueStart, end: index });
    if (quote) index++;
  }
  return markup.length;
}

function rawTextEndOf(tagName: string): RegExp | undefined {
  return Object.hasOwn(RAW_TEXT_END, tagName) ? RAW_TEXT_END[tagName] : undefined;
}

function matchAt(pattern: RegExp, markup: string, index: number): string {
  pattern.lastIndex = index;
  return pattern.exec(markup)?.[0] ?? '';
}

function indexOfMatch(pattern: RegExp, markup: string, start: number): number {
  pattern.lastIndex = start;
  return pattern.exec(markup)?.index ?? markup.length;
}

function endOf(markup: string, text: string, start: number): number {
  const end = markup.indexOf(text, start);
  return end === -1 ? markup.length : end;
}
