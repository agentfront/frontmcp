/**
 * `@frontmcp/adapter-openapi/document-loader`: every OpenAPI document FrontMCP loads goes through these functions, so
 * each has the same defaults. An entry of its own, so a bundle of `@frontmcp/skill-bundles` does not hold
 * `OpenapiAdapter`.
 */
/* eslint-disable no-restricted-syntax -- the one place that calls the loaders of mcp-from-openapi */
import { OpenAPIToolGenerator, type LoadOptions } from 'mcp-from-openapi';

import { escapeControlCharacters } from '@frontmcp/utils';

export type { LoadOptions, OpenAPIToolGenerator } from 'mcp-from-openapi';

/**
 * `options` with FrontMCP's defaults for what they leave out: the document is validated and its `$ref`s are resolved
 * inside it, a redirect of its URL is not followed, and no `$ref` to another document is read. A caller that names
 * `refResolution.allowedProtocols` lets other documents be read; the other fields of `refResolution` only say from where.
 */
export function withLoadDefaults(options: LoadOptions = {}): LoadOptions {
  return {
    ...options,
    validate: options.validate ?? true,
    dereference: options.dereference ?? true,
    followRedirects: options.followRedirects ?? false,
    refResolution: { ...options.refResolution, allowedProtocols: options.refResolution?.allowedProtocols ?? [] },
  };
}

/** Loads a document given as an object, with {@link withLoadDefaults}. */
export function loadDocument(document: object, options?: LoadOptions): Promise<OpenAPIToolGenerator> {
  return OpenAPIToolGenerator.fromJSON(document, withLoadDefaults(options));
}

/** Loads the document at `url`, with {@link withLoadDefaults}. */
export function loadDocumentFromUrl(url: string, options?: LoadOptions): Promise<OpenAPIToolGenerator> {
  return OpenAPIToolGenerator.fromURL(url, withLoadDefaults(options));
}

/** Loads the document in the local file `filePath`, with {@link withLoadDefaults}. */
export function loadDocumentFromFile(filePath: string, options?: LoadOptions): Promise<OpenAPIToolGenerator> {
  return OpenAPIToolGenerator.fromFile(filePath, withLoadDefaults(options));
}

/** The keywords of a JSON Schema whose value is data, and those whose value holds schemas by names of the author's. */
const DATA_KEYWORDS = new Set(['const', 'default', 'enum', 'example', 'examples']);
const NAMED_SCHEMAS = new Set([
  '$defs',
  'definitions',
  'dependencies',
  'dependentSchemas',
  'patternProperties',
  'properties',
]);

/**
 * The distinct `$ref`s of `document`, or of a part of one, that point outside it (not `#...`), as a message shows them:
 * without the user name and password, the query string and the fragment of a URL. With `areSchemas`, the part is JSON
 * Schemas, and a `$ref` in their data (an example, a default, a value of an `enum`) is a key like any other.
 */
export function externalRefs(document: unknown, { areSchemas = false } = {}): string[] {
  const refs = new Set<string>();
  // An object can stand in one place as a schema, and in another as a map of schemas by their names
  const seen = { fields: new Set<object>(), names: new Set<object>() };
  const stack: Array<[node: unknown, keys: 'fields' | 'names']> = [[document, 'fields']];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, keys] = next;
    if (!node || typeof node !== 'object' || seen[keys].has(node)) continue;
    seen[keys].add(node);
    const ref = (node as { $ref?: unknown }).$ref;
    if (typeof ref === 'string' && !ref.startsWith('#')) refs.add(shownRef(ref));
    const isSchema = areSchemas && keys === 'fields';
    for (const [key, value] of Object.entries(node)) {
      if (isSchema && DATA_KEYWORDS.has(key)) continue;
      stack.push([value, isSchema && NAMED_SCHEMAS.has(key) ? 'names' : 'fields']);
    }
  }
  return [...refs];
}

/** The most characters of a `$ref` in a message. */
const MAX_SHOWN_REF = 500;
/** Stands for what is left out in front, so that the rest does not look like a whole address. */
const LEFT_OUT = '...@';
/** Spaces and control characters in front, which a URL is read without. */
const NOT_VISIBLE = /^[^!-\uffff]+/;
const POINTER = /#\/[^?#]*/;
/** A text without a colon, a backslash and `//`, which are where a user name and a password can begin. */
const PATH = /^(?!.*\/\/)[^:\\]*$/s;
/** A host and a part of its path, neither with a colon: an `@` behind them is one of the path. */
const PATH_OF_HOST = /^(?:[^:/\\]*:)?\/{2,}[^:/\\@]+\/[^:\\]*$/;
/** A host, with its port, whose path has begun. */
const WHOLE_HOST = /^(?:(?:[^:/\\]*:)?\/{2,})?[^:/\\@]+(?::\d+)?\//;

/**
 * A `$ref` without its query and fragment; of a path, a JSON Pointer stays, which says which part of the file it is. Where
 * a user name or a password can stand before the last `@`, only what is behind it is shown.
 */
function shownRef(ref: string): string {
  const [beforeQuery] = ref.split(/[?#]/, 1);
  const rest = ref.slice(beforeQuery.length);
  const address = beforeQuery.replace(NOT_VISIBLE, '');
  // A URL is read without them
  const text = address.replace(/[\t\n\r]/g, '');
  const end = text.lastIndexOf('@') + 1;
  const beforeEnd = text.slice(0, end);
  const isWhole = PATH.test(beforeEnd) || PATH_OF_HOST.test(beforeEnd);
  const left = isWhole ? text : text.slice(end);
  const hasMore = rest.includes('@');
  // A password can hold the `?` or the `#` that the address ends at
  if (hasMore && !PATH.test(left) && !WHOLE_HOST.test(left)) return LEFT_OUT;
  const pointer = PATH.test(text) && !hasMore ? (POINTER.exec(rest)?.[0] ?? '') : '';
  const shown = isWhole ? `${address}${pointer}` : `${LEFT_OUT}${left}`;
  return escapeControlCharacters(shown.length > MAX_SHOWN_REF ? `${shown.slice(0, MAX_SHOWN_REF)}...` : shown);
}
