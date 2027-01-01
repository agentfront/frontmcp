import { z } from '@frontmcp/lazy-zod';
import { matchLimitCheck, slowPatternsIn, type MatchLimitCheck, type PatternPlace } from '@frontmcp/utils';

import { CheckWork, isTooWide, MAX_CHECK_STEPS, WorkReader } from './openapi.check-work';
import {
  countWritten,
  limitWork,
  MAX_SCHEMA_PARTS,
  readJsonSchema,
  refuseUnmatched,
  SchemaPartsError,
  SchemaPartsMeter,
  toZodSchema,
  type SchemaCheck,
} from './openapi.schema-check';
import { Definitions, withPrefixedDefinitions } from './openapi.schema-definitions';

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
  /** JSON Pointers of the unions that are too large for the limit of steps: no value in their place is checked. */
  tooLargeUnions: string[];
  /** JSON Pointers of the objects with more properties than a check can read: no value in their place is checked. */
  tooWideObjects: string[];
}

/** An input of a tool, or a whole input schema: once for all tools whose schema has the same text. */
interface SchemaPart {
  /** The schema as it is given to the check. */
  source: unknown;
  /** The schema in the form that Zod reads; undefined once it is compiled and nothing in it needs to be counted. */
  checkable?: Json;
  /** The same with names for its definitions that no other part has, made for the first count beside others. */
  beside?: Json;
  unchecked: string[];
  tooLargeUnions: string[];
  tooWideObjects: string[];
  isCounted: boolean;
  slowPatterns?: PatternPlace[];
  compiled?: CompiledPart | { error: unknown };
}

interface CompiledPart {
  schema: z.ZodTypeAny;
  optional?: z.ZodTypeAny;
  work: CheckWork;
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
  private readonly meter: SchemaPartsMeter;
  /** By the text of the schema, for each way to read it. */
  private readonly known = new Map<PartReading['change'], Record<'whole' | 'part', Map<string, SchemaPart>>>();
  /** The texts of the schemas that count to the limit: each once, also where it is read in two ways. */
  private readonly counted = new Set<string>();
  /** The parts that were read since the last ones were compiled. */
  private toCompile: SchemaPart[] = [];
  /** How many parts were given such names. */
  private named = 0;

  /**
   * @param maxParts - The limit that the host set, lower or higher
   * @param maxSteps - The limit that the arguments are checked with
   */
  constructor(
    maxParts = MAX_SCHEMA_PARTS,
    private readonly maxSteps = MAX_CHECK_STEPS,
  ) {
    this.meter = new SchemaPartsMeter(maxParts, tooManyParts);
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
    if (!this.counted.has(writtenAs)) countWritten(source, this.meter);
    this.counted.add(writtenAs);
    const { checkable, ...found } = readJsonSchema(source, {
      isWhole,
      meter: this.meter,
      maxSteps: this.maxSteps,
    });
    const part: SchemaPart = {
      source,
      checkable,
      ...found,
      isCounted: matchLimitCheck(checkable, 'zod') !== undefined,
    };
    this.toCompile.push(part);
    return part;
  }

  private checkOfPart({ part, path }: PlacedPart): SharedSchemaCheck {
    const { schema, work } = this.compiled(part);
    const findings = findingsIn([{ part, path }]);
    // An object of its own, which can refuse more than the one that is shared
    const check = schema.clone();
    limitWork(check, work);
    if (part.isCounted)
      refuseUnmatched(
        check,
        limitOf(() => part.checkable),
      );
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
    if (placed.some(({ part }) => part.isCounted)) {
      refuseUnmatched(
        schema,
        limitOf(() => this.countedIn({ properties, required, additional })),
      );
    }
    const works = new Map([...properties].map(([name, { part }]) => [name, this.compiled(part).work]));
    limitWork(
      schema,
      CheckWork.ofInputs(
        works,
        required,
        typeof additional === 'object' ? this.compiled(additional.part).work : undefined,
      ),
    );
    const findings = findingsIn(placed);
    if (isTooWide(Object.keys(shape).length)) findings.tooWideObjects.unshift('/');
    return { schema, ...findings };
  }

  /**
   * The schema of the texts to count: those of all inputs are counted together. The definitions of each input stand beside
   * those of the others.
   */
  private countedIn({ properties, additional }: ObjectParts): Json {
    const $defs: Json = {};
    const countedOf = (part: SchemaPart): Json => {
      if (part.checkable?.['$defs'] === undefined) return part.checkable as Json;
      part.beside ??= withPrefixedDefinitions(part.checkable, `input${++this.named}-`);
      const { $defs: own, ...schema } = part.beside;
      Object.assign($defs, own);
      return schema;
    };
    const counted: Json = {
      type: 'object',
      properties: Object.fromEntries(
        [...properties].flatMap(([name, { part }]) => (part.isCounted ? [[name, countedOf(part)]] : [])),
      ),
      ...(typeof additional === 'object' && additional.part.isCounted
        ? { additionalProperties: countedOf(additional.part) }
        : {}),
    };
    return { ...withDeclared(counted, [...properties.keys()]), $defs };
  }

  private schemaIn(part: SchemaPart, isRequired: boolean): z.ZodTypeAny {
    const compiled = this.compiled(part);
    return isRequired ? compiled.schema : (compiled.optional ??= compiled.schema.optional());
  }

  private compiled(part: SchemaPart): CompiledPart {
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
      const references = together.map(({ checkable }) => definitions.refTo(checkable as Json));
      const properties = Object.fromEntries(references.map((reference, index) => [`part${index}`, reference]));
      const all = toZodSchema({
        type: 'object',
        properties,
        required: Object.keys(properties),
        $defs: definitions.schemas,
      }) as z.ZodObject;
      const reader = new WorkReader(definitions.schemas);
      together.forEach((part, index) => {
        part.compiled = { schema: all.shape[`part${index}`] as z.ZodTypeAny, work: reader.read(references[index]) };
      });
    } catch {
      for (const part of together) alone.push(part);
    }
    for (const part of alone) {
      try {
        const checkable = part.checkable as Json;
        part.compiled = { schema: toZodSchema(checkable), work: CheckWork.of(checkable) };
      } catch (error) {
        part.compiled = { error };
      }
    }
    for (const part of parts) if (!part.isCounted) part.checkable = undefined;
  }
}

function tooManyParts(maxParts: number): string {
  return (
    `The input schemas of the tools have more than ${maxParts} parts, where an input that several tools have counts ` +
    'once. Leave operations out (generateOptions.includeTags, includePaths or includeOperations), or allow more ' +
    'with generateOptions.maxTotalSchemaNodes'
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

/** What the parts of a schema leave out, their slow patterns, and the unions and objects that are too large, with their places in the schema. */
function findingsIn(placed: PlacedPart[]): Omit<SharedSchemaCheck, 'schema'> {
  const placesOf = (kind: 'unchecked' | 'tooLargeUnions' | 'tooWideObjects'): string[] =>
    placed.flatMap(({ part, path }) =>
      part[kind].map((pointer) => (path !== '' && pointer === '/' ? path : `${path}${pointer}`)),
    );
  return {
    unchecked: placesOf('unchecked'),
    tooLargeUnions: placesOf('tooLargeUnions'),
    tooWideObjects: placesOf('tooWideObjects'),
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
function limitOf(checkableOf: () => unknown): MatchLimitCheck {
  let limit: { check: MatchLimitCheck | undefined } | undefined;
  return (value) => {
    limit ??= { check: matchLimitCheck(checkableOf(), 'zod') };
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
