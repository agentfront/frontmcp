import type { McpOpenAPITool } from 'mcp-from-openapi';

import { pathParameterProblem } from '@frontmcp/utils';

import { labelOf, refusedHeaderValue, refusedInput, refusedPath } from './openapi.request-errors';
import { sendsItemsApart, sendsPropertiesApart, type StyledValue } from './openapi.request-names';
import { declaredDefaults, takesType } from './openapi.schema-check';
import { cookieTextProblem, hasOpenQuote, headerTextProblem } from './openapi.wire-texts';

export interface TextOptions {
  /** Accept a `/` in the value of a path parameter. */
  allowPathSlashes?: boolean;
}

/** The most objects inside each other a value is sent with. */
const MAX_DEPTH = 30;

/**
 * A value as `buildHttpRequest` takes it: every item a text, which the API reads back as it was given.
 *
 * @throws InvalidInputError for an item that is no text, or that the API can read as several
 * @throws PublicMcpError `INVALID_PATH_PARAMETER` or `INVALID_HEADER_VALUE` for a text its place can't carry
 */
export function textsOf(tool: McpOpenAPITool, value: StyledValue, input: unknown, options: TextOptions = {}): unknown {
  const texts = new ValueTexts(tool, value, options);
  if (Array.isArray(input)) return texts.ofList(input);
  // A cookie has no form for an object
  if (isRecord(input) && (value.type !== 'cookie' || value.style === 'cookie')) return texts.ofObject(input);
  return texts.ofItem(input);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class ValueTexts {
  /** What stands between the items of a list, or between the properties of an object, sent as one text. */
  private readonly separator: string;

  constructor(
    private readonly tool: McpOpenAPITool,
    private readonly value: StyledValue,
    private readonly options: TextOptions,
  ) {
    this.separator = separatorOf(value);
  }

  ofList(input: unknown[]): unknown {
    const items = input.map((item) => this.textOf(item));
    if (items.length === 0 && this.value.type === 'path') this.textOf('');
    if (!sendsItemsApart(this.value)) this.assertReadApart(input, items);
    return items.map((item) => this.escaped(item));
  }

  ofObject(input: Record<string, unknown>): unknown {
    if (this.value.style === 'deepObject') return this.withinBrackets(input, 1);
    const properties = Object.entries(input).filter(([, item]) => item !== undefined);
    const texts = properties.map(([name, item]): [string, string] => [name, this.textOf(item)]);
    if (sendsPropertiesApart(this.value)) {
      return Object.fromEntries(texts.map(([name, text]) => [name, this.escaped(text)]));
    }

    const names = texts.map(([name]) => this.textOf(name));
    if (names.length === 0 && this.value.type === 'path') this.textOf('');
    this.assertReadApart(input, texts.flat());
    if (this.value.explode) this.assertHoldsNone('=', input, names);
    const escaped = texts.map((pair) => pair.map((text) => this.escaped(text)));
    // The library joins an object's names and values with commas, and a list's items with the separator of its style
    return this.separator === ' ' || this.separator === '|' ? escaped.flat() : Object.fromEntries(escaped);
  }

  /** The text of a value that is one item, which the API may still read as a list or an object. */
  ofItem(input: unknown): string {
    const text = this.textOf(input);
    const document = this.tool.inputSchema;
    const isReadAsList = takesType(document, this.value.schema, 'array') && !sendsItemsApart(this.value);
    const isReadAsObject = takesType(document, this.value.schema, 'object') && !sendsPropertiesApart(this.value);
    if (isReadAsList || isReadAsObject) this.assertReadApart(input, [text]);
    this.assertInMatrixParameter(input, [text]);
    if (isReadAsObject && this.value.explode) this.assertHoldsNone('=', input, [text]);
    return this.escaped(text);
  }

  private withinBrackets(input: Record<string, unknown>, depth: number): Record<string, unknown> {
    if (depth > MAX_DEPTH) throw this.refused(`nests deeper than ${MAX_DEPTH} levels`);
    const textsWithin = (item: unknown): unknown => {
      if (Array.isArray(item)) return item.map((inner) => this.escaped(this.textOf(inner)));
      return isRecord(item) ? this.withinBrackets(item, depth + 1) : this.escaped(this.textOf(item));
    };
    return Object.fromEntries(
      Object.entries(input).flatMap(([name, item]) => (item === undefined ? [] : [[name, textsWithin(item)]])),
    );
  }

  private textOf(item: unknown): string {
    if (typeof item === 'object' || item === undefined) {
      throw this.refused(`cannot be ${Array.isArray(item) ? 'an array' : item ? 'an object' : 'null'}`);
    }
    const text = String(item);
    if (/\p{Cs}/u.test(text)) throw this.refused('contains a character that has no UTF-8 form');
    if (this.value.type === 'path') {
      const problem = pathParameterProblem(text, { allowSlashes: this.options.allowPathSlashes });
      if (problem) throw refusedPath(this.tool, this.value.key, problem);
    }
    if (this.value.type === 'header') {
      const problem = headerTextProblem(text);
      if (problem) throw refusedHeaderValue(this.tool, this.value.key, problem);
    }
    if (this.value.type === 'cookie' && this.value.style === 'cookie') {
      const problem = cookieTextProblem(text);
      if (problem) throw this.refused(problem);
    }
    return text;
  }

  /** Checks that the API reads each of the texts, which are sent as one, as it is: it splits that one at the separator. */
  private assertReadApart(input: unknown, texts: string[]): void {
    this.assertHoldsNone(this.separator, input, texts);
    this.assertInMatrixParameter(input, texts);
    // A list in a header may have empty items, which its reader leaves out
    if (this.value.type !== 'header' || typeof input !== 'object') return;
    if (texts.includes('')) throw this.refused('cannot contain an empty text');
    if (texts.some(hasOpenQuote) && !this.isDeclaredDefault(input)) {
      throw this.refused(`cannot contain a '"' that is not closed`);
    }
  }

  /** Checks that a matrix parameter goes on to the end of its texts: the next one begins at a `;`. */
  private assertInMatrixParameter(input: unknown, texts: string[]): void {
    if (this.value.type !== 'path' || this.value.style !== 'matrix') return;
    this.assertHoldsNone(';', input, texts, "is a matrix parameter, which a ';' ends, so it cannot contain one");
  }

  private assertHoldsNone(
    separator: string,
    input: unknown,
    texts: string[],
    problem = `joins its values with '${separator}', so none of them can contain it`,
  ): void {
    if (texts.some((text) => text.includes(separator)) && !this.isDeclaredDefault(input)) throw this.refused(problem);
  }

  /** Whether the value is a default of the parameter, which the author of the document wrote as the API reads it. */
  private isDeclaredDefault(input: unknown): boolean {
    const defaults = declaredDefaults(this.tool.inputSchema, this.value.schema);
    return defaults.some((declared) => JSON.stringify(declared) === JSON.stringify(input));
  }

  /**
   * The text for the escaping the library gives its place. It sends most cookies as they are, and with `allowReserved`
   * the percent escapes of a text too, which the API would read as other characters. A `;` separates pairs to some APIs.
   */
  private escaped(text: string): string {
    if (this.value.type === 'cookie' && this.value.style !== 'cookie') return encodeURIComponent(text);
    if (!this.value.allowReserved) return text;
    return text.replace(/%(?=[0-9A-Fa-f]{2})/g, '%25').replaceAll(';', '%3B');
  }

  private refused(problem: string): Error {
    return refusedInput(this.tool, `${labelOf(this.value)} ${problem}`);
  }
}

function separatorOf({ type, style = '', explode }: StyledValue): string {
  if (type === 'path' && explode) return { label: '.', matrix: ';' }[style] ?? ',';
  if (type === 'query' || type === 'body') return { spaceDelimited: ' ', pipeDelimited: '|' }[style] ?? ',';
  return ',';
}
