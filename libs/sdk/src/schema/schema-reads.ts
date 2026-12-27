/**
 * How often a JSON Schema validator reads the parts of a value. That depends on the value and on the schema together, so the
 * schema that the validator gets counts its own reads, and a check ends at a limit.
 */

type Json = Record<string, unknown>;

/** Up to this many reads, a check finds every problem of a value. */
export const READS_WITH_ALL_PROBLEMS = 15_000;
/** The reads that any value can take, with Ajv and in a Worker. */
export const READS_OF_ANY_VALUE = 3_000_000;
export const READS_IN_A_WORKER = 300_000;
/** The most that a value with many parts can take beside them: {@link withReadLimit}. */
export const MORE_READS_OF_MANY_PARTS = 3_000_000;

const REFS = ['$ref', '$dynamicRef', '$recursiveRef'];
const WRITTEN_REF = /"\$(?:dynamicRef|recursiveRef|ref)":/;
/** With a reference to anything but a definition, a property of the root can also be one of other parts. */
const REF_BESIDE_DEFINITIONS = /"\$(?:dynamicRef|recursiveRef|ref)":"(?!#\/(?:\$defs|definitions)\/)/;

/**
 * The keywords for which a validator goes through every item of a list, every name of an object or a whole text, and how
 * many of those count as one read: of the names, each one does. `enum` and `const` do so where one of their values is a
 * list or an object. All other keywords look at one place, or at one for each of the names, values or schemas that they
 * hold: {@link workOf} counts those.
 */
const OF_ITEMS = ['items', 'additionalItems', 'unevaluatedItems', 'contains', 'uniqueItems'];
const OF_NAMES = [
  'additionalProperties',
  'unevaluatedProperties',
  'patternProperties',
  'propertyNames',
  'minProperties',
  'maxProperties',
];
const OF_TEXTS = ['minLength', 'maxLength', 'pattern', 'format'];
const ITEMS_OF_A_READ = 16;
const CHARACTERS_OF_A_READ = 256;
/** How many schemas count as one read where a validator goes through them once. */
const SCHEMAS_OF_A_READ = 32;
/** A `format` is one more schema for a validator, or several: that of a date calls a function. */
const SCHEMAS_OF_A_FORMAT = 8;
/** How many values of an `enum` count as one schema. Each name in `required` and in `properties` does. */
const VALUES_OF_A_SCHEMA = 4;
/** A schema with more schemas in it than these is counted where it is read. */
const SCHEMAS_OF_A_LARGE_ONE = 16;
/** An `anyOf` with more branches is read to its end: {@link readsEveryBranch}. */
const MOST_BRANCHES = 100;
/** How many properties of the root a refusal can name. */
const MOST_PLACES = 200;
/** In a Worker, how many names and values a schema can hold within its one read, and how many more count as another. */
const HELD_IN_ONE_READ = 32;
const HELD_OF_A_READ = 8;

/** The keywords that a check adds to a schema for Ajv. */
const OWN_KEYWORD = /^frontmcp:(?:reads|first|uniqueItems)$/;
const READS_KEYWORD = 'frontmcp:reads';
const FIRST_KEYWORD = 'frontmcp:first';

/** The keywords for an Ajv instance that compiles the schemas of {@link countedForAjv}. */
export const AJV_READ_KEYWORDS = [
  {
    keyword: READS_KEYWORD,
    before: '$ref',
    errors: false,
    /**
     * `mark`: `true`, or the property of the root that the schema is for, or `false` for a value that breaks a schema, or 0
     * for a schema that is counted only because it is a large one
     */
    compile(mark: unknown, schema: Json) {
      if (mark === false) return addFailure;
      const own = (mark === 0 ? 0 : 1) + (workOf(schema) - 1) / SCHEMAS_OF_A_READ;
      return counterOf(own, wholeReadsOf(schema), typeof mark === 'string' ? mark : undefined);
    },
  },
  { keyword: FIRST_KEYWORD, before: '$ref', macro: (schema: Json) => schema },
];

type CountReads = (value: unknown) => true;

/** Ajv puts each function that it is given into the code for a schema, so schemas with the same reads share one. */
const counters = new Map<string, CountReads>();
const MAX_COUNTERS = 1_000;

/** One for a `place` is not shared: a name can have any length, and no more than {@link MOST_PLACES} have one. */
function counterOf(own: number, reads: WholeReads, place?: string): CountReads {
  if (place !== undefined) return newCounter(own, reads, place);
  const key = JSON.stringify([own, reads]);
  let counter = counters.get(key);
  if (!counter) {
    counter = newCounter(own, reads);
    if (counters.size >= MAX_COUNTERS) counters.clear();
    counters.set(key, counter);
  }
  return counter;
}

function newCounter(own: number, { items, names, texts, constants }: WholeReads, place?: string): CountReads {
  return (value) => {
    let reads = own;
    if (typeof value === 'string') reads += (value.length * texts) / CHARACTERS_OF_A_READ;
    else if (Array.isArray(value)) reads += (value.length * items + constants) / ITEMS_OF_A_READ;
    else if (names > 0 && isObject(value)) {
      reads += Object.keys(value).length * names + constants / ITEMS_OF_A_READ;
    }
    return addReads(reads, place);
  };
}

interface WholeReads {
  items: number;
  names: number;
  texts: number;
  constants: number;
}

/**
 * How often a schema has a validator read each item, name or character of a value, the schemas for them included, and how
 * many parts the lists and objects of its `const` and `enum` have.
 */
function wholeReadsOf(schema: Json): WholeReads {
  const readsOf = (keywords: string[]) =>
    keywords.reduce(
      (reads, keyword) =>
        keyword in schema ? reads + 1 + workIn(schema[keyword], !NAMED_SCHEMAS.has(keyword)) : reads,
      0,
    );
  const values: unknown[] = [schema['const'], ...(Array.isArray(schema['enum']) ? schema['enum'] : [])];
  const holders = values.filter((value) => typeof value === 'object' && value !== null);
  return {
    items: readsOf(OF_ITEMS),
    names: readsOf(OF_NAMES) + holders.filter(isObject).length,
    texts: readsOf(OF_TEXTS),
    constants: holders.reduce<number>((parts, holder) => parts + partsOf(holder), 0),
  };
}

/** How many schemas a validator goes through for one value with `schema`, itself included. */
function workOf(schema: Json): number {
  const { required, properties, enum: values } = schema;
  let work = 1 + ('format' in schema ? SCHEMAS_OF_A_FORMAT : 0);
  if (Array.isArray(required)) work += required.length;
  if (isObject(properties)) work += Object.keys(properties).length;
  if (Array.isArray(values)) work += values.length / VALUES_OF_A_SCHEMA;
  for (const [key, part] of Object.entries(schema)) {
    if (!DATA.has(key) && !DEFINITIONS.has(key)) work += workIn(part, !NAMED_SCHEMAS.has(key));
  }
  return work;
}

/** The same for the value of a keyword. A schema in it that counts its own reads is only one. */
function workIn(part: unknown, isSchema: boolean): number {
  if (typeof part !== 'object' || part === null) return 0;
  if (isSchema && !Array.isArray(part)) return READS_KEYWORD in part ? 1 : workOf(part as Json);
  return Object.values(part).reduce<number>((work, inner) => work + workIn(inner, true), 0);
}

/** How many names and values the validator of a Worker goes through for one value with `schema`, without inner schemas. */
function heldBy(schema: Json): number {
  let held = 0;
  for (const [key, part] of Object.entries(schema)) {
    if (HELD.has(key)) held += partsOf(part);
    else if (NAMED_SCHEMAS.has(key) && !DEFINITIONS.has(key) && isObject(part)) held += Object.keys(part).length;
  }
  return held;
}

/** Whether an error of Ajv only says that a schema of {@link plainPartsFirst} found one, which stands beside it. */
export function isOfFirstParts(error: { keyword: string }): boolean {
  return error.keyword === FIRST_KEYWORD;
}

/** A schema that counts what a validator reads, and how many of the schemas in it do. */
export interface CountedSchema {
  schema: unknown;
  counting: number;
}

/** A value that was not checked to its end. */
export class Unchecked {
  /**
   * @param reason - Why, as the end of a sentence about the value
   * @param place - The property of the value that the validator was in, where that is known
   */
  constructor(
    readonly reason: string,
    readonly place?: string,
  ) {}
}

const TOO_MANY_READS = 'it takes more reads than the limit of a check';
const TOO_MANY_LEVELS = 'it has more levels than a check reads';

class ReadLimitError extends Error {}

interface Run {
  left: number;
  /** How often the value broke a schema of {@link withoutProblems} */
  failures: number;
  /** What the limit is raised by, once, when it is reached */
  more?: () => number;
  place?: string;
}

let run: Run | undefined;

/**
 * Runs a validator on `value` with a counted schema.
 *
 * @param counting - Where given, the value can also take one read of each of its parts with each of so many schemas, up to
 *   {@link MORE_READS_OF_MANY_PARTS}. An ordinary value takes fewer
 */
export function withReadLimit<Result>(
  value: unknown,
  { limit, counting }: { limit: number; counting?: number },
  validate: () => Result,
): { result: Result; failures: number } | Unchecked {
  const own: Run = {
    left: limit,
    failures: 0,
    more: counting ? () => Math.min(partsOf(value) * counting, MORE_READS_OF_MANY_PARTS) : undefined,
  };
  run = own;
  try {
    const result = validate();
    return { result, failures: own.failures };
  } catch (error) {
    if (error instanceof ReadLimitError) return new Unchecked(TOO_MANY_READS, own.place);
    if (error instanceof RangeError) return new Unchecked(TOO_MANY_LEVELS, own.place);
    throw error;
  } finally {
    run = undefined;
  }
}

/** The run of {@link withReadLimit} that a keyword is called in, if any: an object of its own for each. */
export const runNow = (): object | undefined => run;

function addReads(reads: number, place?: string): true {
  if (!run) return true;
  if (place !== undefined) run.place = place;
  run.left -= reads;
  if (run.left >= 0) return true;
  run.left += run.more?.() ?? 0;
  run.more = undefined;
  if (run.left < 0) throw new ReadLimitError();
  return true;
}

function addFailure(): false {
  if (run) run.failures += 1;
  return false;
}

/** How many values are in `value`, with itself: those of an object that stands in it twice only once. */
function partsOf(value: unknown): number {
  const holders = new Set<object>();
  const add = (part: unknown) => typeof part === 'object' && part !== null && holders.add(part);
  let parts = 1;
  add(value);
  for (const holder of holders) {
    const inner: unknown[] = Object.values(holder);
    parts += inner.length;
    inner.forEach(add);
  }
  return parts;
}

/**
 * Whether Ajv has to read every branch of an `anyOf`, also after one that takes the value: for a keyword that asks which
 * parts of a value the schemas beside it have read, and for a long `anyOf`, as it writes each branch into the one before.
 */
export function readsEveryBranch(schema: unknown): boolean {
  if (/"unevaluated(?:Items|Properties)":/.test(JSON.stringify(schema) ?? '')) return true;
  const parts = [schema];
  for (const part of parts) {
    if (!isObject(part) && !Array.isArray(part)) continue;
    const { anyOf } = part as Json;
    if (Array.isArray(anyOf) && anyOf.length > MOST_BRANCHES) return true;
    for (const inner of Object.values(part)) if (typeof inner === 'object' && inner !== null) parts.push(inner);
  }
  return false;
}

/**
 * A keyword in a schema that only a check adds: with it, the schema would change what is counted. A name or a value can be
 * the same text. What stands in a `default` or in `examples` is a value where no reference can lead there.
 */
export function ownKeywordIn(schema: unknown): string | undefined {
  if (!JSON.stringify(schema)?.includes('"frontmcp:')) return undefined;
  let own: string | undefined;
  const find = (part: Json) => {
    own ??= Object.keys(part).find((key) => OWN_KEYWORD.test(key));
    return part;
  };
  mapSchemas(schema, find, hasRefs(schema) ? AJV : ANY_READER);
  return own;
}

/** Whether a schema has a reference. Without one, it reads each part of a value as often as the schema says it. */
export function hasRefs(schema: unknown): boolean {
  return WRITTEN_REF.test(JSON.stringify(schema) ?? '');
}

/** A copy of `schema` for which Ajv counts the reads, with {@link AJV_READ_KEYWORDS}. */
export function countedForAjv(schema: unknown): CountedSchema {
  const counted = countedBeside(schema);
  forEachPropertyOfTheRoot(counted.schema, (part, name) => (part[READS_KEYWORD] = name));
  return counted;
}

/** The same for a schema that another one refers to: a refusal does not name its properties. */
export function countedBeside(schema: unknown): CountedSchema {
  let counting = 0;
  const counted = mapSchemasForAjv(schema, (part) => {
    const isWhole = Object.values(wholeReadsOf(part)).some((reads) => reads > 0) || REFS.some((ref) => ref in part);
    if (!isWhole && workOf(part) <= SCHEMAS_OF_A_LARGE_ONE) return part;
    counting += 1;
    return { [READS_KEYWORD]: isWhole || 0, ...part };
  });
  return { schema: counted, counting };
}

/** A copy of `schema` that counts the reads of a validator which takes no keywords of others: it reads each `type` once. */
export function countingItself(schema: unknown): CountedSchema {
  let counting = 0;
  const places = new Map<unknown, string>();
  const count = (part: Json) => {
    counting += 1;
    const { type } = part;
    const reads = 1 + Math.max(0, heldBy(part) - HELD_IN_ONE_READ) / HELD_OF_A_READ;
    const get = () => addReads(reads, places.get(part)) && type;
    return Object.defineProperty(part, 'type', { enumerable: 'type' in part, get });
  };
  const counted = mapSchemas(schema, count, WORKER);
  forEachPropertyOfTheRoot(counted, (part, name) => places.set(part, name));
  return { schema: counted, counting };
}

/**
 * Of a schema with a reference: no other one can have a value refused for its reads. And of one where a validator comes to
 * all parts of a value through the properties: what another keyword has it read would count for the property before it.
 */
function forEachPropertyOfTheRoot(schema: unknown, visit: (part: Json, name: string) => void): void {
  if (!isObject(schema) || !hasRefs(schema) || REF_BESIDE_DEFINITIONS.test(JSON.stringify(schema))) return;
  if (Object.entries(schema).some(([key, part]) => leadsBesideProperties(key, part))) return;
  const { properties, [FIRST_KEYWORD]: first } = schema;
  if (!isObject(properties) || Object.keys(properties).length > MOST_PLACES) return;
  const parts = [...Object.entries(properties), ...Object.entries((first as Json | undefined)?.['properties'] ?? {})];
  for (const [name, part] of parts) if (isObject(part)) visit(part, name);
}

/** Whether a keyword of the root has a validator read more than the value itself and its properties. */
function leadsBesideProperties(keyword: string, held: unknown): boolean {
  if (REFS.includes(keyword)) return true;
  const isRead = !DATA.has(keyword) && !DEFINITIONS.has(keyword) && !ROOT_KEYWORDS.has(keyword);
  return isRead && typeof held === 'object' && held !== null;
}

/**
 * As {@link plainPartsFirst}, for a validator that takes no keywords of others: it checks the properties in their order.
 */
export function plainPropertiesFirst(schema: unknown): unknown {
  const change = (part: Json) => {
    const { properties } = part;
    if (!isObject(properties) || !hasRefs(properties)) return part;
    const plain: [string, unknown][] = [];
    const others: [string, unknown][] = [];
    for (const entry of Object.entries(properties)) (hasRefs(entry[1]) ? others : plain).push(entry);
    return { ...part, properties: Object.fromEntries([...plain, ...others]) };
  };
  return mapSchemas(schema, change, WORKER);
}

/**
 * A copy of `schema` for which Ajv first checks what holds no reference. A schema of one `kind` is then left at another
 * `kind`, wherever that stands in it.
 */
export function plainPartsFirst(schema: unknown): unknown {
  return mapSchemasForAjv(schema, (part) => {
    const { properties, required } = part;
    if (!isObject(properties) || !hasRefs(part)) return part;
    const plain = Object.fromEntries(Object.entries(properties).filter(([, property]) => !hasRefs(property)));
    return { [FIRST_KEYWORD]: { properties: plain, ...(required === undefined ? {} : { required }) }, ...part };
  });
}

/**
 * A copy of `schema` with which Ajv says of a schema that is referred to only that the value breaks it. The failures that
 * {@link withReadLimit} gives are how often that was.
 */
export function withoutProblems(schema: unknown): unknown {
  return mapSchemasForAjv(schema, (part) => {
    const refs = REFS.filter((ref) => ref in part);
    if (refs.length === 0) return part;
    const rest = Object.fromEntries(Object.entries(part).filter(([key]) => !refs.includes(key)));
    const broken = refs.map((ref) => ({ if: { [ref]: part[ref] }, else: { [READS_KEYWORD]: false } }));
    return { ...rest, allOf: [...(Array.isArray(part['allOf']) ? part['allOf'] : []), ...broken] };
  });
}

/** The keywords with a value, not a schema, those with one that a validator reads, and those with a schema for each name. */
const DATA = new Set(['const', 'enum', 'default', 'examples', 'dependentRequired']);
const HELD = new Set(['const', 'enum', 'required', 'dependentRequired']);
const DEFINITIONS = new Set(['$defs', 'definitions']);
/** Those that say nothing of a part of a value, or only of its properties. */
const ROOT_KEYWORDS = new Set(['type', 'required', 'properties', FIRST_KEYWORD]);
const NAMED_SCHEMAS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
]);

/** What a reader takes for a schema: not a value, nor an object that holds a schema for each name. */
interface Reader {
  isValue(keyword: string, held: unknown): boolean;
  names: Set<string>;
}

const ANY_READER: Reader = { isValue: (keyword) => DATA.has(keyword), names: NAMED_SCHEMAS };

/** A `$ref` can lead Ajv into any value. Only those that it compares itself are none that a check can change. */
const AJV: Reader = {
  isValue: (keyword, held) =>
    keyword === 'const' ||
    (keyword === 'enum' && Array.isArray(held)) ||
    (keyword === 'dependentRequired' && isObject(held) && Object.values(held).every(Array.isArray)),
  names: NAMED_SCHEMAS,
};

/** The schemas that `@cfworker/json-schema` finds a `$ref` in: it takes the object in `dependencies` for one. */
const WORKER: Reader = {
  isValue: (keyword) => ['const', 'enum', 'default'].includes(keyword),
  names: new Set([...NAMED_SCHEMAS].filter((keyword) => keyword !== 'dependencies')),
};

/** `schema` with `change` made to a copy of each schema in it, the inner ones first. */
export function mapSchemas(
  schema: unknown,
  change: (schema: Json) => Json,
  reader: Reader = ANY_READER,
  isSchema = true,
): unknown {
  if (typeof schema !== 'object' || schema === null) return schema;
  if (Array.isArray(schema)) return schema.map((part) => mapSchemas(part, change, reader, isSchema));
  const copy = Object.fromEntries(
    Object.entries(schema).map(([key, part]) => {
      if (isSchema && reader.isValue(key, part)) return [key, part];
      return [key, mapSchemas(part, change, reader, !(isSchema && reader.names.has(key)))];
    }),
  );
  return isSchema ? change(copy) : copy;
}

/** The same for all copies that Ajv compiles. */
export const mapSchemasForAjv = (schema: unknown, change: (schema: Json) => Json): unknown =>
  mapSchemas(schema, change, AJV);

/** The objects in a schema for Ajv that {@link mapSchemasForAjv} takes for none: where Ajv reads one, it is not counted. */
export function noSchemasIn(schema: unknown): Set<unknown> {
  const found = new Set<unknown>();
  const visit = (part: unknown, kind: 'schema' | 'names' | 'value'): void => {
    if (typeof part !== 'object' || part === null) return;
    if (kind !== 'schema' && !Array.isArray(part)) found.add(part);
    for (const [key, inner] of Object.entries(part)) {
      if (kind === 'value' || (kind === 'schema' && AJV.isValue(key, inner))) visit(inner, 'value');
      else if (Array.isArray(part)) visit(inner, kind);
      else visit(inner, kind === 'schema' && AJV.names.has(key) ? 'names' : 'schema');
    }
  };
  visit(schema, 'schema');
  return found;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
