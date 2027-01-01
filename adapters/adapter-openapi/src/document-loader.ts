/**
 * `@frontmcp/adapter-openapi/document-loader`: every OpenAPI document FrontMCP loads goes through these functions, so
 * each has the same defaults. An entry of its own, so a bundle of `@frontmcp/skill-bundles` does not hold
 * `OpenapiAdapter`.
 */
/* eslint-disable no-restricted-syntax -- the one place that calls the loaders of mcp-from-openapi */
import { OpenAPIToolGenerator, type LoadOptions } from 'mcp-from-openapi';

import { withoutUserInfo } from './openapi.request-url';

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
 * a URL without its user name and password. With `areSchemas`, the part is JSON Schemas, and a `$ref` in their data (an
 * example, a default, a value of an `enum`) is a key like any other.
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
    if (typeof ref === 'string' && !ref.startsWith('#')) refs.add(withoutUserInfo(ref));
    const isSchema = areSchemas && keys === 'fields';
    for (const [key, value] of Object.entries(node)) {
      if (isSchema && DATA_KEYWORDS.has(key)) continue;
      stack.push([value, isSchema && NAMED_SCHEMAS.has(key) ? 'names' : 'fields']);
    }
  }
  return [...refs];
}
