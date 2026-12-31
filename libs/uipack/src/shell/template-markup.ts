import { decodeAttributeValue, isScriptUrl, URL_ATTRIBUTES } from './sanitize-html';

/** From the index `start` up to `end`. */
export interface Span {
  start: number;
  end: number;
}

/** Markup, and the spans of it that are values the author of the template neither wrote nor trusted, in their order. */
export interface TemplateMarkup {
  markup: string;
  inserted: Span[];
}

const TAG_START = /<[A-Za-z]/g;
const NAME_END = /[\t\n\f\r />]/g;
const BETWEEN_ATTRIBUTES = /[\t\n\f\r /]*/y;
const ATTRIBUTE_NAME = /[^>][^\t\n\f\r />=]*/y;
const WHITESPACE = /[\t\n\f\r ]*/y;
const UNQUOTED_VALUE_END = /[\t\n\f\r >]/g;

/**
 * The markup with `#` for each URL that an inserted value made a script: the value of an attribute such as `href` with
 * an inserted span in it, unless what stands before that span is a script URL already.
 */
export function withoutInsertedScriptUrls(template: TemplateMarkup): TemplateMarkup {
  let checked = template;
  let scripts = insertedScriptsOf(checked);
  // What is left can read differently once a value is gone
  while (scripts.length > 0) {
    checked = withoutValues(checked, scripts);
    scripts = insertedScriptsOf(checked);
  }
  return checked;
}

function insertedScriptsOf(template: TemplateMarkup): Span[] {
  if (template.inserted.length === 0) return [];
  return urlValuesOf(template.markup)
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

/**
 * The values of the URL attributes of every tag that `markup` can hold. A parser begins a tag at a `<` and a letter
 * alone, and reads all attributes alike, so no comment, script or drawing around them has to be understood.
 */
function urlValuesOf(markup: string): Span[] {
  const values: Span[] = [];
  const read = new Set<number>();
  const endOfName = endFinder(NAME_END, markup);
  const endOfUnquotedValue = endFinder(UNQUOTED_VALUE_END, markup);

  const readAttributes = (start: number) => {
    let index = start;
    while (index < markup.length && !read.has(index)) {
      read.add(index);
      index += matchAt(BETWEEN_ATTRIBUTES, markup, index).length;
      const name = matchAt(ATTRIBUTE_NAME, markup, index);
      if (name === '') return;
      index += name.length;
      const equals = index + matchAt(WHITESPACE, markup, index).length;
      if (markup[equals] !== '=') continue;
      index = equals + 1 + matchAt(WHITESPACE, markup, equals + 1).length;
      const quote = markup[index] === '"' || markup[index] === "'" ? markup[index] : undefined;
      const valueStart = quote ? index + 1 : index;
      const valueEnd = quote ? indexOfOrEnd(markup, quote, valueStart) : endOfUnquotedValue(valueStart);
      if (URL_ATTRIBUTES.has(name.toLowerCase())) values.push({ start: valueStart, end: valueEnd });
      index = quote ? valueEnd + 1 : valueEnd;
    }
  };

  // A template can be the attributes of a tag that another one writes
  readAttributes(0);
  for (const { index } of markup.matchAll(TAG_START)) readAttributes(endOfName(index));
  return values;
}

/** Finds the next match of `pattern` from an index on, or the end; the indexes up to the one found need no search. */
function endFinder(pattern: RegExp, markup: string): (index: number) => number {
  let searchedFrom = 0;
  let found = -1;
  return (index) => {
    if (index < searchedFrom || index > found) {
      pattern.lastIndex = index;
      searchedFrom = index;
      found = pattern.exec(markup)?.index ?? markup.length;
    }
    return found;
  };
}

function matchAt(pattern: RegExp, markup: string, index: number): string {
  pattern.lastIndex = index;
  return pattern.exec(markup)?.[0] ?? '';
}

function indexOfOrEnd(markup: string, text: string, start: number): number {
  const end = markup.indexOf(text, start);
  return end === -1 ? markup.length : end;
}
