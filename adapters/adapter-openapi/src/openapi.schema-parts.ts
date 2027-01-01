import { z } from '@frontmcp/lazy-zod';
import { matchLimitCheck, slowPatternsIn, type MatchLimitCheck, type PatternPlace } from '@frontmcp/utils';

import {
  MAX_SCHEMA_PARTS,
  readJsonSchema,
  refuseUnmatched,
  SchemaPartsError,
  toZodSchema,
  type SchemaCheck,
} from './openapi.schema-check';

type Json = Record<string, unknown>;

/** How a schema is read. */
export interface PartReading {
  /** Whether a `$ref` to `#` means this schema, not the document that it is a part of; true by default. */
  isWhole?: boolean;
  /** Changes the schema, and each one in it, before it is read. */
  change?: (schema: unknown) => unknown;
}

/** A check that shares what it can with the others of the document. */
export interface SharedSchemaCheck extends SchemaCheck {
  /** The patterns that can take too long for a text of 1,000 characters. */
  slowPatterns(): PatternPlace[];
}

/** An input of a tool, or a whole input schema: once for all tools whose schema has the same text. */
interface SchemaPart {
  /** The schema as it is given to the check. */
  source: unknown;
  /** The schema in the form that Zod reads; undefined once it is compiled and nothing in it needs to be counted. */
  checkable?: Json;
  unchecked: string[];
  isCounted: boolean;
  slowPatterns?: PatternPlace[];
  compiled?: { schema: z.ZodTypeAny; optional?: z.ZodTypeAny } | { error: unknown };
}

/** A part of an input schema, and where it is in it. */
interface PlacedPart {
  part: SchemaPart;
  path: string;
}

/** An input schema whose inputs can be read one by one. */
interface ObjectParts {
  properties: Map<string, PlacedPart>;
  required: string[];
  /** What other properties are: refused, anything, or of a schema. */
  additional: boolean | PlacedPart;
}

/**
 * The checks of the input schemas of all tools of a document. An input that several tools have is read once, and what the
 * inputs have in common, such as an object in the bodies of many operations, is compiled once. The checks are the same as
 * those of `compileSchemaCheck`.
 */
export class InputSchemaChecks {
  private readonly maxParts: number;
  private partsLeft: number;
  /** By the text of the schema, for each way to read it. */
  private readonly known = new Map<PartReading['change'], Record<'whole' | 'part', Map<string, SchemaPart>>>();
  /** The texts of the schemas that count to the limit: each once, also where it is read in two ways. */
  private readonly counted = new Set<string>();
  /** The parts that were read since the last ones were compiled. */
  private toCompile: SchemaPart[] = [];

  /** @param maxParts - A higher limit than {@link MAX_SCHEMA_PARTS}, where the host set one */
  constructor(maxParts?: number) {
    this.maxParts = Math.max(MAX_SCHEMA_PARTS, maxParts ?? 0);
    this.partsLeft = this.maxParts;
  }

  /**
   * Reads a schema. The first check that is taken compiles every schema that was read until then, all of them together.
   *
   * @returns the check of the schema
   * @throws SchemaPartsError when the schemas have too many parts
   */
  read(jsonSchema: unknown, reading: PartReading = {}): () => SharedSchemaCheck {
    let read: ObjectParts | PlacedPart;
    try {
      read = this.partsOf(jsonSchema, reading) ?? { part: this.partOf(jsonSchema, reading), path: '' };
    } catch (error) {
      if (error instanceof SchemaPartsError) throw error;
      return () => {
        throw error;
      };
    }
    return () => ('part' in read ? this.checkOfPart(read) : this.checkOfObject(read));
  }

  /** The inputs of a schema that says nothing of the object as a whole, and refers to no other place; else undefined. */
  private partsOf(jsonSchema: unknown, reading: PartReading): ObjectParts | undefined {
    if (!isRecord(jsonSchema) || jsonSchema['type'] !== 'object') return undefined;
    const { properties = {}, required = [], additionalProperties = true } = jsonSchema;
    if (!isRecord(properties) || !Array.isArray(required) || !required.every((name) => typeof name === 'string')) {
      return undefined;
    }
    if (Object.keys(jsonSchema).some((keyword) => !READ_BY_PROPERTY.has(keyword) && !keyword.startsWith('x-'))) {
      return undefined;
    }
    const isListed = typeof additionalProperties !== 'boolean';
    const inputs = Object.entries(properties).filter(([, schema]) => schema !== undefined);
    const texts = [...inputs.map(([, schema]) => schema), ...(isListed ? [additionalProperties] : [])].map(textOf);
    if (texts.some((text) => REFERENCE.test(text))) return undefined;

    const placed = (text: string, path: string): PlacedPart => ({ part: this.partOfText(text, reading), path });
    return {
      properties: new Map(
        inputs.map(([name], index) => [name, placed(texts[index], `/properties/${pointerSegment(name)}`)]),
      ),
      required,
      additional: isListed ? placed(texts[inputs.length], '/additionalProperties') : additionalProperties,
    };
  }

  private partOf(schema: unknown, reading: PartReading): SchemaPart {
    return this.partOfText(textOf(schema), reading);
  }

  private partOfText(text: string, { isWhole = true, change }: PartReading, writtenAs = text): SchemaPart {
    const known = this.knownBy(change)[isWhole ? 'whole' : 'part'];
    let part = known.get(text);
    if (part === undefined) {
      part = change
        ? this.partOfText(textOf(change(JSON.parse(text))), { isWhole }, writtenAs)
        : this.readPart(JSON.parse(text), isWhole, writtenAs);
      known.set(text, part);
    }
    return part;
  }

  private knownBy(change: PartReading['change']): Record<'whole' | 'part', Map<string, SchemaPart>> {
    const known = this.known.get(change) ?? { whole: new Map(), part: new Map() };
    this.known.set(change, known);
    return known;
  }

  private readPart(source: unknown, isWhole: boolean, writtenAs: string): SchemaPart {
    if (!this.counted.has(writtenAs)) this.count(source);
    this.counted.add(writtenAs);
    const { checkable, unchecked } = readJsonSchema(source, { isWhole, count: (parts) => this.take(parts) });
    const part: SchemaPart = {
      source,
      checkable,
      unchecked,
      isCounted: matchLimitCheck(checkable, 'zod') !== undefined,
    };
    this.toCompile.push(part);
    return part;
  }

  /** Counts a schema before it is read. */
  private count(schema: unknown): void {
    const open = [schema];
    while (open.length > 0) {
      const next = open.pop();
      this.take(1);
      const isList = Array.isArray(next);
      for (const inner of typeof next === 'object' && next !== null ? Object.values(next) : []) {
        if (isList || (typeof inner === 'object' && inner !== null)) open.push(inner);
      }
    }
  }

  private take(parts: number): void {
    this.partsLeft -= parts;
    if (this.partsLeft < 0) throw tooManyParts(this.maxParts);
  }

  private checkOfPart({ part, path }: PlacedPart): SharedSchemaCheck {
    const { schema } = this.compiled(part);
    const findings = findingsIn([{ part, path }]);
    if (!part.isCounted) return { schema, ...findings };
    // An object of its own, which can refuse more than the one that is shared
    const check = schema.clone();
    refuseUnmatched(check, limitOf(part.checkable));
    return { schema: check, ...findings };
  }

  private checkOfObject({ properties, required, additional }: ObjectParts): SharedSchemaCheck {
    const names = new Set(required);
    const ofOthers =
      typeof additional === 'object' ? this.compiled(additional.part).schema : additional ? z.any() : z.never();
    const shape = Object.fromEntries([
      ...[...properties].map(([name, { part }]): [string, z.ZodTypeAny] => [
        name,
        this.schemaIn(part, names.has(name)),
      ]),
      ...[...names].filter((name) => !properties.has(name)).map((name): [string, z.ZodTypeAny] => [name, ofOthers]),
    ]);
    const object = z.object(shape);
    const schema =
      additional === false ? object.strict() : additional === true ? object.loose() : object.catchall(ofOthers);

    const placed = [...properties.values(), ...(typeof additional === 'object' ? [additional] : [])];
    // The texts of all inputs are counted together, so the check is one of the whole object
    const counted = {
      type: 'object',
      properties: Object.fromEntries(
        [...properties].flatMap(([name, { part }]) => (part.isCounted ? [[name, part.checkable]] : [])),
      ),
      ...(typeof additional === 'object' && additional.part.isCounted
        ? { additionalProperties: additional.part.checkable }
        : {}),
    };
    if (placed.some(({ part }) => part.isCounted)) {
      refuseUnmatched(schema, limitOf(withDeclared(counted, [...properties.keys()])));
    }
    return { schema, ...findingsIn(placed) };
  }

  private schemaIn(part: SchemaPart, isRequired: boolean): z.ZodTypeAny {
    const compiled = this.compiled(part);
    return isRequired ? compiled.schema : (compiled.optional ??= compiled.schema.optional());
  }

  private compiled(part: SchemaPart): { schema: z.ZodTypeAny; optional?: z.ZodTypeAny } {
    if (part.compiled === undefined) this.compileAll();
    const { compiled } = part;
    if (compiled === undefined || 'error' in compiled) throw compiled?.error;
    return compiled;
  }

  /** Compiles the parts together. When Zod does not take them, each is compiled by itself, and the others stay. */
  private compileAll(): void {
    const parts = this.toCompile;
    this.toCompile = [];
    // A part with definitions of its own refers to them by its own names
    const alone = parts.filter(({ checkable }) => checkable?.['$defs'] !== undefined);
    const together = parts.filter(({ checkable }) => checkable?.['$defs'] === undefined);
    try {
      const definitions = new Definitions();
      const properties = Object.fromEntries(
        together.map(({ checkable }, index) => [`part${index}`, definitions.refTo(checkable as Json)]),
      );
      const all = toZodSchema({
        type: 'object',
        properties,
        required: Object.keys(properties),
        $defs: definitions.schemas,
      }) as z.ZodObject;
      together.forEach((part, index) => (part.compiled = { schema: all.shape[`part${index}`] as z.ZodTypeAny }));
    } catch {
      alone.push(...together);
    }
    for (const part of alone) {
      try {
        part.compiled = { schema: toZodSchema(part.checkable as Json) };
      } catch (error) {
        part.compiled = { error };
      }
    }
    for (const part of parts) if (!part.isCounted) part.checkable = undefined;
  }
}

function tooManyParts(maxParts: number): SchemaPartsError {
  return new SchemaPartsError(
    `The input schemas of the tools have more than ${maxParts} parts, where an input that several tools have counts ` +
      'once. Leave operations out (generateOptions.includeTags, includePaths or includeOperations), or allow more ' +
      'with generateOptions.maxTotalSchemaNodes',
  );
}

/** Keywords of an input schema that say nothing of its object as a whole, beside `x-…`. */
const READ_BY_PROPERTY = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'title',
  'description',
  'examples',
  'deprecated',
  '$comment',
  '$schema',
  '$defs',
  'definitions',
]);

/** The text of a schema with a keyword that can lead to another place in the document, or that is written like one. */
const REFERENCE = /"\$(?:ref|dynamicRef|recursiveRef)":/;

const SCHEMA_KEYWORDS = ['items', 'additionalProperties'];
const SCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'];
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties'];

/** Schemas as definitions that refer to each other, one for all that are the same. */
class Definitions {
  readonly schemas: Record<string, Json> = {};
  private readonly names = new Map<string, string>();

  refTo(schema: Json): Json {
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
    const text = JSON.stringify(own);
    let name = this.names.get(text);
    if (name === undefined) {
      name = `schema${this.names.size + 1}`;
      this.names.set(text, name);
      this.schemas[name] = own;
    }
    return { $ref: `#/$defs/${name}` };
  }
}

/** What the parts of a schema leave out, and their slow patterns, with their places in the schema. */
function findingsIn(placed: PlacedPart[]): Omit<SharedSchemaCheck, 'schema'> {
  return {
    unchecked: placed.flatMap(({ part, path }) =>
      part.unchecked.map((pointer) => (path !== '' && pointer === '/' ? path : `${path}${pointer}`)),
    ),
    slowPatterns: () =>
      placed.flatMap(({ part, path }) =>
        (part.slowPatterns ??= slowPatternsIn(part.source)).map((found) => ({
          ...found,
          path: `${path}${found.path}`,
        })),
      ),
  };
}

/** The schema of the texts to count, where `additionalProperties` is only about the names that are not declared. */
function withDeclared(counted: Json, declared: string[]): Json {
  if (counted['additionalProperties'] === undefined) return counted;
  const others = declared.map((name): [string, unknown] => [name, true]);
  return { ...counted, properties: { ...Object.fromEntries(others), ...(counted['properties'] as Json) } };
}

/** `matchLimitCheck` of a schema, made for the first value: many tools of a document are never called. */
function limitOf(checkable: unknown): MatchLimitCheck {
  let limit: { check: MatchLimitCheck | undefined } | undefined;
  return (value) => {
    limit ??= { check: matchLimitCheck(checkable, 'zod') };
    return limit.check?.(value);
  };
}

/** The JSON text of a schema, which leaves out what JSON has no form for. */
function textOf(schema: unknown): string {
  return JSON.stringify(schema) ?? 'null';
}

function pointerSegment(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
