import { z } from '@frontmcp/lazy-zod';

import { isJsonObject } from './openapi.names';
import { SUBSCHEMA_KEYWORDS, SUBSCHEMA_LIST_KEYWORDS, SUBSCHEMA_MAP_KEYWORDS } from './openapi.unresolved-refs';

type Json = Record<string, unknown>;

/** `\p{L}` or `\u{1F600}`, which mean something else in a pattern without the flag `u`. */
const UNICODE_ESCAPE = /\\[pPu]\{/;
/** Stands beside such a pattern, so that `z.fromJSONSchema` hands the schema that it made of it to its registry. */
const HAS_UNICODE_PATTERN = 'x-frontmcp-has-unicode-pattern';

/** A copy of a schema with what `read` makes of each schema in it, except of the branches of its `oneOf`. */
export function withSubschemas(schema: Json, read: (subschema: unknown) => unknown): Json {
  const copy = { ...schema };
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    if (keyword in copy) copy[keyword] = read(copy[keyword]);
  }
  for (const keyword of SUBSCHEMA_LIST_KEYWORDS) {
    const subschemas = copy[keyword];
    if (Array.isArray(subschemas)) copy[keyword] = subschemas.map(read);
  }
  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    const subschemasByName = copy[keyword];
    if (typeof subschemasByName === 'object' && subschemasByName !== null) {
      copy[keyword] = Object.fromEntries(
        Object.entries(subschemasByName).map(([name, subschema]) => [name, read(subschema)]),
      );
    }
  }
  return copy;
}

function withUnicodePatternsMarked(schema: unknown): unknown {
  if (!isJsonObject(schema)) return schema;
  const copy = withSubschemas(schema, withUnicodePatternsMarked);
  if (Array.isArray(copy['oneOf'])) copy['oneOf'] = copy['oneOf'].map(withUnicodePatternsMarked);
  const { pattern } = copy;
  return typeof pattern === 'string' && UNICODE_ESCAPE.test(pattern) ? { ...copy, [HAS_UNICODE_PATTERN]: true } : copy;
}

const registry = {
  add(schema: z.ZodTypeAny, { [HAS_UNICODE_PATTERN]: isMarked, ...meta }: Json): void {
    if (isMarked) readPatternsAsUnicode(schema);
    // The global registry keeps a schema with an `id` for good
    delete meta['id'];
    if (Object.keys(meta).length > 0) z.globalRegistry.add(schema, meta);
  },
};

interface SchemaParts {
  innerType?: z.ZodTypeAny;
  options?: z.ZodTypeAny[];
  checks?: { _zod: { def: { format?: string; pattern?: RegExp } } }[];
}

function readPatternsAsUnicode(schema: z.ZodTypeAny): void {
  const { innerType, options = [], checks = [] } = schema._zod.def as SchemaParts;
  for (const { _zod: check } of checks) {
    const { format, pattern } = check.def;
    if (format !== 'regex' || !pattern || !UNICODE_ESCAPE.test(pattern.source)) continue;
    check.def.pattern = asUnicode(pattern);
  }
  for (const part of [innerType, ...options]) if (part) readPatternsAsUnicode(part);
}

/** `matchLimitCheck` counts the steps of both readings of a pattern before a text is matched. */
function asUnicode(pattern: RegExp): RegExp {
  try {
    return new RegExp(pattern.source, 'u');
  } catch {
    return pattern;
  }
}

/** The Zod schema of a JSON Schema. A pattern with `\p{…}` or `\u{…}` is read as Unicode. */
export function zodSchemaOf(jsonSchema: unknown): z.ZodTypeAny {
  return z.fromJSONSchema(
    withUnicodePatternsMarked(jsonSchema) as Parameters<typeof z.fromJSONSchema>[0],
    { defaultTarget: 'draft-2020-12', registry } as unknown as Parameters<typeof z.fromJSONSchema>[1],
  );
}
