type Json = Record<string, unknown>;

/** Stands beside what `toZodSchema` finishes, so that `z.fromJSONSchema` hands the schema it made of it on. */
export const IS_FINISHED_HERE = 'x-frontmcp-is-finished-here';
export const REFERENCE = 'reference';

/** A `$ref`, whose schema is resolved once it is compiled. */
export function referenceTo(name: string): Json {
  return { $ref: `#/$defs/${name}`, [IS_FINISHED_HERE]: REFERENCE };
}

const SCHEMA_KEYWORDS = ['items', 'additionalProperties'];
const SCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'];
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties'];

/** Schemas as definitions that refer to each other, one for all that are the same: Zod makes one check for each. */
export class Definitions {
  readonly schemas: Record<string, Json> = {};
  private readonly names = new Map<string, string>();

  refTo(schema: Json): Json {
    // What refers to a definition is shared already
    if (schema['$ref'] !== undefined) return schema;
    const own = this.withRefs(schema);
    const text = JSON.stringify(own);
    let name = this.names.get(text);
    if (name === undefined) {
      name = `shared${this.names.size + 1}`;
      this.names.set(text, name);
      this.schemas[name] = own;
    }
    return referenceTo(name);
  }

  /** The schema with a reference in the place of each schema in it. */
  withRefs(schema: Json): Json {
    const refOf = (inner: unknown): unknown => (isRecord(inner) ? this.refTo(inner) : inner);
    const own: Json = { ...schema };
    // Not `not`, `contains` and `propertyNames`, which Zod reads where they stand
    for (const keyword of SCHEMA_KEYWORDS) if (isRecord(own[keyword])) own[keyword] = refOf(own[keyword]);
    for (const keyword of SCHEMA_LIST_KEYWORDS) {
      const list = own[keyword];
      if (Array.isArray(list)) own[keyword] = list.map(refOf);
    }
    for (const keyword of SCHEMA_MAP_KEYWORDS) {
      const map = own[keyword];
      if (isRecord(map)) {
        own[keyword] = Object.fromEntries(Object.entries(map).map(([name, inner]) => [name, refOf(inner)]));
      }
    }
    return own;
  }
}

/** The same schema, where what stands in it several times, its own definitions included, is one definition. */
export function withSharedParts({ $defs, ...schema }: Json): Json {
  const shared = new Definitions();
  const own = shared.withRefs(schema);
  const definitions = Object.entries(($defs ?? {}) as Record<string, Json>).map(([name, definition]) => [
    name,
    shared.withRefs(definition),
  ]);
  return { ...own, $defs: { ...Object.fromEntries(definitions), ...shared.schemas } };
}

const TO_DEFINITION = '#/$defs/';

/**
 * The same schema, where the name of each of its definitions begins with `prefix`, so that it can stand in another schema
 * beside those of others. A `$ref` in a value, such as a default, is no reference and stays.
 */
export function withPrefixedDefinitions(schema: Json, prefix: string): Json {
  const prefixed = (inner: unknown): unknown =>
    Array.isArray(inner) ? inner.map(prefixed) : isRecord(inner) ? withPrefixedDefinitions(inner, prefix) : inner;
  const prefixedIn = (map: unknown, nameOf = (name: string): string => name): unknown =>
    isRecord(map)
      ? Object.fromEntries(Object.entries(map).map(([name, inner]) => [nameOf(name), prefixed(inner)]))
      : map;
  const own: Json = { ...schema };
  const { $ref: ref, $defs } = own;
  if (typeof ref === 'string' && ref.startsWith(TO_DEFINITION)) {
    own['$ref'] = `${TO_DEFINITION}${prefix}${ref.slice(TO_DEFINITION.length)}`;
  }
  for (const keyword of INNER_KEYWORDS) if (own[keyword] !== undefined) own[keyword] = prefixed(own[keyword]);
  for (const keyword of SCHEMA_MAP_KEYWORDS) if (own[keyword] !== undefined) own[keyword] = prefixedIn(own[keyword]);
  if ($defs !== undefined) own['$defs'] = prefixedIn($defs, (name) => `${prefix}${name}`);
  return own;
}

/** Keywords that make a check of their own for each type. */
const LIMIT_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
  'contains',
  'minProperties',
  'maxProperties',
  'propertyNames',
]);
/** Keywords that hold a schema, or several, in the place where they stand. */
const INNER_KEYWORDS = new Set(['contains', 'propertyNames', ...SCHEMA_KEYWORDS, ...SCHEMA_LIST_KEYWORDS]);

/**
 * How many parts Zod keeps of a schema, where each is about a kilobyte or less: a check for each type, two for a limit, and
 * one for a property, a branch, a listed value, an annotation, and every few characters of a text.
 */
export function partsKeptOf({ $defs, ...schema }: Json): number {
  let parts = 0;
  const open: unknown[] = [schema, ...Object.values($defs ?? {})];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (!isRecord(next)) {
      parts += 1;
      continue;
    }
    parts += Array.isArray(next['type']) ? 1 + next['type'].length : next['type'] === 'integer' ? 3 : 1;
    for (const [keyword, value] of Object.entries(next)) {
      if (LIMIT_KEYWORDS.has(keyword)) parts += 2;
      if (INNER_KEYWORDS.has(keyword)) for (const inner of [value].flat()) open.push(inner);
      else if (SCHEMA_MAP_KEYWORDS.includes(keyword)) {
        for (const [name, inner] of Object.entries(value ?? {})) {
          parts += (keyword === 'properties' ? 1 : 4) + partsOfText(name);
          // What is shared counts where it is defined, and what stands beside the reference here
          if (!isReferenceAlone(inner)) open.push(inner);
        }
      } else if (keyword !== 'type' && keyword !== '$ref' && value !== REFERENCE) parts += 1 + partsOfValue(value);
    }
  }
  return parts;
}

function isReferenceAlone(schema: unknown): boolean {
  if (!isRecord(schema) || schema['$ref'] === undefined) return false;
  return Object.keys(schema).every((keyword) => keyword === '$ref' || keyword === IS_FINISHED_HERE);
}

/** So many characters of a text count as one part. */
const CHARACTERS_OF_PART = 32;

export function partsOfText(text: string): number {
  return 1 + Math.floor(text.length / CHARACTERS_OF_PART);
}

/** The parts of a value that is no schema, such as a default. */
function partsOfValue(value: unknown): number {
  if (typeof value !== 'object' || value === null) return Math.floor(String(value).length / CHARACTERS_OF_PART);
  const lengths = Array.isArray(value) ? value.length : 0;
  return lengths + partsOfText(JSON.stringify(value));
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
