import { safeParseInput, z } from '@frontmcp/lazy-zod';
import { matchLimitCheck, type MatchLimitCheck, type UnmatchedText } from '@frontmcp/utils';

type Json = Record<string, unknown>;

/** The most parts that the input schemas of one document are compiled with: every schema, object and item of a list. */
export const MAX_SCHEMA_PARTS = 500_000;

/** The most parts that a schema by itself has beyond those it is written with. */
const MAX_REPEATED_PARTS = 100_000;

/** The input schemas of a document, or one schema by itself, have more parts than are compiled. */
export class SchemaPartsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaPartsError';
  }
}

/** A JSON Schema as a check of values. */
export interface SchemaCheck {
  schema: z.ZodTypeAny;
  /** JSON Pointers of the keywords the check leaves out; everything else in the schema is checked. */
  unchecked: string[];
}

/**
 * Compiles a JSON Schema (2020-12, with the draft-04 and draft-07 forms OpenAPI documents carry) into a Zod schema.
 * A keyword that can't be checked, such as a pattern that JavaScript can't read, is left out by itself and named in
 * `unchecked`. A value with a text that would take too long to match is refused before it is checked: see
 * `matchLimitCheck`.
 *
 * @param isWhole - Whether a `$ref` to `#` means this schema, not the document that it is a part of
 * @throws when the schema is not JSON, such as an object that contains itself
 * @throws SchemaPartsError when what it refers to has to be read too many times
 */
export function compileSchemaCheck(jsonSchema: unknown, isWhole = true): SchemaCheck {
  const { schema, unchecked, unmatchedIn } = compileUncounted(jsonSchema, { isWhole });
  if (unmatchedIn) refuseUnmatched(schema, unmatchedIn);
  return { schema, unchecked };
}

/** What the check of an answer says of it, and the text that was too long to match, if one was. */
export type CheckedAnswer = CheckedValue & { unmatched?: UnmatchedText };

/**
 * Compiles a JSON Schema as {@link compileSchemaCheck} does, for the answers to requests that are made already. One with a
 * text that would take too long to match is not refused for it: it is checked without the patterns that have such a limit.
 * What only they can decide goes with them, so that no answer is refused for it: the schema for the names one matches and
 * the `additionalProperties` beside it, `maxContains` where the `contains` has one, and that a second branch of a `oneOf`
 * does not take the answer.
 */
export function compileAnswerCheck(jsonSchema: unknown): (answer: unknown) => CheckedAnswer {
  const { schema, unmatchedIn } = compileUncounted(jsonSchema, {});
  let rest: z.ZodTypeAny | undefined;
  return (answer) => {
    const unmatched = unmatchedIn?.(answer);
    if (!unmatched) return checkValue(schema, answer);
    rest ??= compileUncounted(jsonSchema, { isMatched: (pattern) => !matchLimitCheck({ pattern }) }).schema;
    return { ...checkValue(rest, answer), unmatched };
  };
}

/** How a schema is read. */
interface Reading {
  /** Whether a `$ref` to `#` means this schema; true by default. */
  isWhole?: boolean;
  /** Which patterns the check has, all by default; the others are left out as one that JavaScript can't read. */
  isMatched?(pattern: string): boolean;
  /** Counts what is read more than once, before it is read; by default up to {@link MAX_REPEATED_PARTS} for a schema. */
  count?(parts: number): void;
}

function compileUncounted(jsonSchema: unknown, reading: Reading): SchemaCheck & { unmatchedIn?: MatchLimitCheck } {
  const { checkable, unchecked } = readJsonSchema(jsonSchema, reading);
  const schema = toZodSchema(checkable);
  const unmatchedIn = matchLimitCheck(checkable, 'zod');
  return { schema, unchecked, unmatchedIn };
}

/** The Zod schema of what {@link readJsonSchema} made of a schema. */
export function toZodSchema(checkable: Json): z.ZodTypeAny {
  return z.fromJSONSchema(
    checkable as Parameters<typeof z.fromJSONSchema>[0],
    { defaultTarget: 'draft-2020-12', registry: finishingRegistry } as Parameters<typeof z.fromJSONSchema>[1],
  ) as z.ZodTypeAny;
}

/** Reads the texts of a value before the schema matches any of them with a pattern. */
export function refuseUnmatched(schema: z.ZodTypeAny, unmatchedIn: MatchLimitCheck): void {
  const { run, constr } = schema._zod;
  schema._zod.run = (payload, ctx) => {
    const unmatched = unmatchedIn(payload.value);
    if (!unmatched) return run(payload, ctx);
    const { path, message } = unmatched;
    payload.issues.push({ code: 'custom', input: payload.value, inst: schema, path, message });
    return payload;
  };
  // Zod makes a copy of a schema with its constructor: the copy refuses them too
  schema._zod.constr = function copyOf(def: unknown) {
    const copy = new constr(def) as z.ZodTypeAny;
    refuseUnmatched(copy, unmatchedIn);
    return copy;
  } as unknown as typeof constr;
}

/** Stands beside patterns and listed values, so that `z.fromJSONSchema` hands the schema it made of them on. */
const IS_FINISHED_HERE = 'x-frontmcp-is-finished-here';

/**
 * What `z.fromJSONSchema` makes is finished when it registers a schema: it compiles every pattern without Unicode, where
 * {@link regExpOf} reads it, and Zod writes the listed values into the text of each problem, where one text is enough.
 */
const finishingRegistry = {
  add(schema: z.ZodTypeAny, { [IS_FINISHED_HERE]: isFinishedHere, ...meta }: Json): void {
    if (isFinishedHere) finish(schema);
    // The global registry keeps a schema with an `id` for good
    delete meta['id'];
    if (Object.keys(meta).length > 0) z.globalRegistry.add(schema, meta);
  },
};

/** The parts of a Zod schema that `z.fromJSONSchema` makes of one JSON Schema. */
interface SchemaParts {
  innerType?: z.ZodTypeAny;
  out?: z.ZodTypeAny;
  left?: z.ZodTypeAny;
  right?: z.ZodTypeAny;
  keyType?: z.ZodTypeAny;
  options?: z.ZodTypeAny[];
  checks?: { _zod: { def: { format?: string; pattern?: RegExp } } }[];
}

const finished = new WeakSet<z.ZodTypeAny>();

function finish(schema: z.ZodTypeAny): void {
  if (finished.has(schema)) return;
  finished.add(schema);
  if (schema instanceof z.ZodEnum || schema instanceof z.ZodLiteral) nameValuesOnce(schema);
  const { innerType, out, left, right, keyType, options = [], checks = [] } = schema._zod.def as SchemaParts;
  for (const { _zod: check } of checks) {
    const { format, pattern } = check.def;
    if (format === 'regex' && pattern) check.def.pattern = regExpOf(pattern.source) ?? pattern;
  }
  for (const part of [innerType, out, left, right, keyType, ...options]) {
    if (part) finish(part);
  }
}

/** Makes the text that names the listed values for the first problem, and uses it for the others. */
function nameValuesOnce({ _zod: { def } }: z.ZodTypeAny): void {
  let text: ReturnType<NonNullable<typeof def.error>>;
  def.error = (issue) => (text ??= z.config().localeError?.(issue));
}

/** What a check says of a value: the value with the schema's defaults filled in, or what the schema refuses in it. */
export type CheckedValue = { ok: true; value: unknown } | { ok: false; problems: SchemaProblem[] };

export interface SchemaProblem {
  path: readonly PropertyKey[];
  message: string;
}

/** Checks a value, without throwing for one the schema can't settle, such as two defaults for the same property. */
export function checkValue(schema: z.ZodTypeAny, value: unknown): CheckedValue {
  try {
    const parsed = safeParseInput(schema, value);
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, problems: problemsOf(parsed.error.issues) };
  } catch {
    return { ok: false, problems: [{ path: [], message: 'the value does not fit every part of its schema' }] };
  }
}

type Issues = z.ZodError['issues'];

/**
 * Where the value breaks the schema. A schema without a `type` is a union of every type, so what the one branch that
 * takes the value's type says of it stands for the union.
 */
function problemsOf(issues: Issues): SchemaProblem[] {
  return issues.flatMap((issue): SchemaProblem[] => {
    const { path, message } = issue;
    const branches = issue.code === 'invalid_union' ? issue.errors.filter((errors) => !isOtherType(errors)) : [];
    if (branches.length !== 1) return [{ path, message }];
    return problemsOf(branches[0]).map((problem) => ({ ...problem, path: [...path, ...problem.path] }));
  });
}

function isOtherType([first]: Issues): boolean {
  return first?.code === 'invalid_type' && first.path.length === 0;
}

/** The `unchecked` keywords of {@link compileSchemaCheck}, without compiling the schema. */
export function uncheckedSchemaKeywords(jsonSchema: unknown): string[] {
  return readJsonSchema(jsonSchema).unchecked;
}

/**
 * Rewrites a schema into the forms `z.fromJSONSchema` enforces. It reads the limits of a value only next to a `type`,
 * reads `$ref`, `enum` and `const` without the limits beside them, lets a property one schema refuses pass where
 * another schema of the same object takes it, and throws for a keyword it doesn't support.
 */
export function readJsonSchema(jsonSchema: unknown, reading: Reading = {}): { checkable: Json; unchecked: string[] } {
  const root: unknown = JSON.parse(JSON.stringify(jsonSchema));
  const count = reading.count ?? countOfOneSchema();
  const reader = new SchemaReader(root, { ...reading, count });
  const checkable = reader.read();
  if (reader.weakened.size === 0) return { checkable, unchecked: [] };
  // Whether a branch of a `oneOf` lost a keyword is known only once every schema it refers to has been read. What the
  // first reader counted is not counted again
  let counted = reader.repeatedParts;
  const countMore = (parts: number): void => {
    const known = Math.min(counted, parts);
    counted -= known;
    if (parts > known) count(parts - known);
  };
  const secondReader = new SchemaReader(root, { ...reading, count: countMore }, reader.weakened);
  return { checkable: secondReader.read(), unchecked: secondReader.unchecked };
}

function countOfOneSchema(): (parts: number) => void {
  let left = MAX_REPEATED_PARTS;
  return (parts) => {
    left -= parts;
    if (left >= 0) return;
    throw new SchemaPartsError(
      `The schema repeats more than ${MAX_REPEATED_PARTS} parts: a closed object (additionalProperties: false) counts ` +
        'again for each reference to it that has other properties beside it, and so does each name such an object takes',
    );
  };
}

const EVERY_TYPE = ['object', 'array', 'string', 'number', 'boolean', 'null'];
const TYPE_NAMES: ReadonlySet<unknown> = new Set([...EVERY_TYPE, 'integer']);

const NUMBER_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minContains',
  'maxContains',
  'minProperties',
  'maxProperties',
]);
/** A number, or in draft-04 a flag that makes `minimum` or `maximum` exclusive. */
const EXCLUSIVE_KEYWORDS = new Set(['exclusiveMinimum', 'exclusiveMaximum']);
const SCHEMA_KEYWORDS = new Set(['items', 'additionalItems', 'additionalProperties', 'contains', 'propertyNames']);
const COMPOSITION_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf']);
const SCHEMA_LIST_KEYWORDS = new Set([...COMPOSITION_KEYWORDS, 'prefixItems']);
/** Keywords that hold for a value of the type they are about. */
const LIMIT_KEYWORDS = new Set([
  ...NUMBER_KEYWORDS,
  ...EXCLUSIVE_KEYWORDS,
  ...SCHEMA_KEYWORDS,
  'prefixItems',
  'pattern',
  'format',
  'uniqueItems',
  'properties',
  'patternProperties',
  'required',
  'not',
]);
const CONSTRAINT_KEYWORDS = new Set([...LIMIT_KEYWORDS, ...COMPOSITION_KEYWORDS, '$ref', 'type', 'enum', 'const']);
/** Keywords that apply another schema to the same value; what that schema reads counts as evaluated. */
const IN_PLACE_KEYWORDS = [
  ...COMPOSITION_KEYWORDS,
  '$ref',
  '$dynamicRef',
  '$recursiveRef',
  'if',
  'dependentSchemas',
  'dependencies',
];
/** Keywords that decide which properties an object may have. */
const PROPERTY_KEYWORDS = ['properties', 'patternProperties', 'additionalProperties', 'required', 'propertyNames'];
const DEPENDENCY_KEYWORDS = ['dependentRequired', 'dependentSchemas', 'dependencies'];
/** Keywords read together with others, and those that hold no limit of the value. */
const READ_APART = new Set([
  ...DEPENDENCY_KEYWORDS,
  'unevaluatedProperties',
  'unevaluatedItems',
  'then',
  'else',
  '$schema',
  '$defs',
  'definitions',
  '__proto__',
]);

/** A `$ref` to a definition, which is one of the schema itself also where `#` is another document. */
const TO_DEFINITION = /^#\/(?:\$defs|definitions)\//;

type Names = ReadonlySet<string>;

/** The names of the properties that the other schemas of a value declare: found when a closed object asks for them. */
type NamesBeside = () => Names;

/** Where a schema stands: the part of the document that holds it, and what else applies to the same value. */
interface SchemaPlace {
  holder: object;
  beside?: NamesBeside;
}

class SchemaReader {
  readonly unchecked: string[] = [];
  /** The parts of the document a keyword was left out of. */
  readonly weakened = new Set<object>();
  private readonly definitions: Json = {};
  /** By what the `$ref` leads to and, where the names beside it matter, those names. */
  private readonly definitionNames = new Map<unknown, Map<string, string>>();
  private readonly nameLists = new Map<string, string>();
  private definitionCount = 0;
  private readonly loops: LoopsOfReferences;
  /** The schemas that were read, and how many parts each has once it is read again. */
  private readonly partsOfRead = new Map<Json, number | undefined>();
  /** How many parts were counted, for what was read more than once. */
  repeatedParts = 0;
  private readonly isWhole: boolean;
  private readonly isMatched: (pattern: string) => boolean;
  private readonly countParts: (parts: number) => void;
  /** What `knownWeakened` holds, and every part of the document that holds one of them or refers to it. */
  private readonly withWeakened: ReadonlySet<unknown>;

  constructor(
    private readonly root: unknown,
    { isWhole = true, isMatched = () => true, count }: Reading & Required<Pick<Reading, 'count'>>,
    knownWeakened: ReadonlySet<object> = new Set(),
  ) {
    this.isWhole = isWhole;
    this.isMatched = isMatched;
    this.countParts = count;
    this.loops = new LoopsOfReferences(root);
    this.withWeakened = knownWeakened.size === 0 ? knownWeakened : withHolders(root, knownWeakened);
  }

  read(): Json {
    const schema = asObjectSchema(this.readSchema(this.root, '', { holder: {} }));
    return this.definitionCount === 0 ? schema : { ...schema, $defs: this.definitions };
  }

  private count(parts: number): void {
    this.repeatedParts += parts;
    this.countParts(parts);
  }

  /** Counts a schema that was read before: a `$ref` leads to it beside other names, or into a part that is read too. */
  private countIfRepeated(schema: Json): void {
    if (!this.partsOfRead.has(schema)) {
      this.partsOfRead.set(schema, undefined);
      return;
    }
    const parts = this.partsOfRead.get(schema) ?? ownPartsOf(schema);
    this.partsOfRead.set(schema, parts);
    this.count(parts);
  }

  private leaveOut(holder: object, location: string): undefined {
    this.weakened.add(holder);
    this.unchecked.push(location || '/');
    return undefined;
  }

  /** `beside` gives the names the other schemas of the same value declare; undefined where there is no other. */
  private readSchema(schema: unknown, at: string, { holder, beside }: SchemaPlace): Json | boolean {
    if (typeof schema === 'boolean') return schema;
    if (!isRecord(schema)) {
      this.leaveOut(holder, at);
      return true;
    }
    this.countIfRepeated(schema);
    const checked: Json = {};
    for (const [keyword, value] of Object.entries(schema)) {
      if (READ_APART.has(keyword)) continue;
      const read = this.readKeyword(schema, keyword, value, `${at}/${pointerSegment(keyword)}`, beside);
      if (read !== undefined) checked[keyword] = read;
    }
    if (listsNoValueOfItsType(checked)) {
      // Such as the numbers of an unquoted `enum: [1, 2]` beside `type: string`: the list says what the API takes
      delete checked['type'];
      this.leaveOut(schema, `${at}/type`);
    }
    this.readUnevaluated(schema, checked, at);
    this.readPatternProperties(schema, checked, at);
    declareRequiredProperties(checked);
    const parts = this.readDependencies(schema, at, beside);
    const { minItems } = checked;
    if (minItems && (checked['prefixItems'] !== undefined || Array.isArray(checked['items']))) {
      // A list shorter than its positions is filled up before its length is read, so the length is a check of its own
      parts.push(inEnforcedForm({ minItems }));
    }
    if (beside || parts.length > 0 || IN_PLACE_KEYWORDS.some((keyword) => schema[keyword] !== undefined)) {
      const names = this.limitPropertiesByItself(schema, checked, at, beside);
      if (names) parts.push(names);
      if (checked['propertyNames'] !== undefined || checked['patternProperties'] !== undefined) {
        parts.push(inEnforcedForm(takeKeywords(checked, PROPERTY_KEYWORDS)));
      }
    }
    if (checked['oneOf'] !== undefined && this.withWeakened.has(schema['oneOf'])) {
      // A branch that lost a keyword matches more values, so "exactly one" would refuse values the schema takes
      parts.push({ anyOf: checked['oneOf'] });
      delete checked['oneOf'];
    }
    if (parts.length > 0) checked['allOf'] = [...((checked['allOf'] as unknown[] | undefined) ?? []), ...parts];
    return inEnforcedForm(checked);
  }

  /** The keyword as the check takes it; undefined where the check goes without it. */
  private readKeyword(schema: Json, keyword: string, value: unknown, at: string, beside?: NamesBeside): unknown {
    const valueIf = (isReadable: boolean): unknown => (isReadable ? value : this.leaveOut(schema, at));

    if (keyword === 'maxContains' && this.withWeakened.has(schema['contains'])) return this.leaveOut(schema, at);
    if (NUMBER_KEYWORDS.has(keyword)) return valueIf(typeof value === 'number');
    if (EXCLUSIVE_KEYWORDS.has(keyword)) return valueIf(typeof value === 'number' || typeof value === 'boolean');
    if (SCHEMA_LIST_KEYWORDS.has(keyword) || (keyword === 'items' && Array.isArray(value))) {
      if (!Array.isArray(value) || (value.length === 0 && COMPOSITION_KEYWORDS.has(keyword))) return valueIf(false);
      const besideItem = COMPOSITION_KEYWORDS.has(keyword) ? this.besideBranches(schema, keyword, value, beside) : [];
      return value.map((item, index) =>
        this.readSchema(item, `${at}/${index}`, { holder: value, beside: besideItem[index] }),
      );
    }
    if (SCHEMA_KEYWORDS.has(keyword)) return this.readSchema(value, at, { holder: schema });
    switch (keyword) {
      case '$ref':
        return this.readReference(schema, value, beside) ?? this.leaveOut(schema, at);
      case 'type':
        if (![value].flat().every((name) => TYPE_NAMES.has(name))) return valueIf(false);
        return Array.isArray(value) ? [...new Set(value)] : value;
      case 'enum':
        return valueIf(Array.isArray(value));
      case 'default':
        // Where the schema takes no `null`, it is how documents write "no default"
        return value === null && !this.takesNull(schema) ? undefined : value;
      case 'required':
        return valueIf(isNameList(value));
      case 'uniqueItems':
        return valueIf(typeof value === 'boolean');
      case 'pattern':
        return valueIf(isUsablePattern(value) && this.isMatched(value));
      case 'properties':
        return isRecord(value) ? this.readSchemaMap(value, at) : valueIf(false);
      case 'patternProperties':
        return valueIf(isRecord(value));
      case 'not':
        if (value === false) return undefined;
        // The two spellings of "no value"
        return value === true || (isRecord(value) && Object.keys(value).length === 0) ? {} : valueIf(false);
      case 'if':
        return schema['then'] === undefined && schema['else'] === undefined ? undefined : valueIf(false);
      case '$dynamicRef':
      case '$recursiveRef':
        return valueIf(false);
      default:
        return value;
    }
  }

  private readSchemaMap(schemas: Json, at: string): Json {
    return Object.fromEntries(
      Object.entries(schemas).map(([name, schema]) => [
        name,
        this.readSchema(schema, `${at}/${pointerSegment(name)}`, { holder: schemas }),
      ]),
    );
  }

  /**
   * For each branch, the names beside it. The branches of an `anyOf` or `oneOf` are alternatives, those of an `allOf`
   * apply together: each has the names that the holder or another branch declares.
   */
  private besideBranches(schema: Json, keyword: string, branches: unknown[], beside?: NamesBeside): NamesBeside[] {
    const ofHolder = once(() => this.namesOf({ ...schema, [keyword]: undefined }, beside));
    if (keyword !== 'allOf') return branches.map(() => ofHolder);
    const ofAll = once(() => {
      const ofBranches = branches.map((branch) => (isRecord(branch) ? this.namesOf(branch) : new Set<string>()));
      const all = new Set(ofHolder());
      const declaredOnce = new Set<string>();
      for (const name of ofBranches.flatMap((names) => [...names])) {
        if (all.has(name)) declaredOnce.delete(name);
        else declaredOnce.add(name);
        all.add(name);
      }
      return { all, ofBranches, declaredOnce };
    });
    return branches.map((_, index) =>
      once(() => {
        const { all, ofBranches, declaredOnce } = ofAll();
        const onlyHere = [...ofBranches[index]].filter((name) => declaredOnce.has(name));
        if (onlyHere.length === 0) return all;
        this.count(all.size);
        const others = new Set(all);
        for (const name of onlyHere) others.delete(name);
        return others;
      }),
    );
  }

  /**
   * The schema a pointer into the document names, kept in `$defs` once. Where a closed object is one of the schemas it
   * applies to the same value, once for each set of names beside the `$ref`, which that object takes.
   */
  private readReference(schema: Json, ref: unknown, besideSchema?: NamesBeside): string | undefined {
    if (typeof ref !== 'string' || !(this.isWhole || TO_DEFINITION.test(ref))) return undefined;
    const target = schemaAt(this.root, ref);
    // A schema that applies itself to the same value would be read for ever
    if (target === undefined || this.loops.isInLoop(schema, target)) return undefined;
    const beside = once(() => this.namesOf({ ...schema, $ref: undefined }, besideSchema));
    const names = this.loops.appliesClosed(target) ? JSON.stringify([...beside()].sort()) : '';
    // Another spelling of the pointer leads to the same schema
    const key = isRecord(target) ? target : ref;
    const known = this.definitionNames.get(key) ?? new Map<string, string>();
    this.definitionNames.set(key, known);
    let name = known.get(names);
    if (name === undefined) {
      this.definitionCount += 1;
      name = `schema${this.definitionCount}`;
      // Named before it is read: the schema may refer to itself
      known.set(names, name);
      this.definitions[name] = asObjectSchema(this.readSchema(target, ref.slice(1), { holder: {}, beside }));
    }
    return `#/$defs/${name}`;
  }

  /** `unevaluated…` means `additionalProperties` or `items` where no other schema applies to the same value. */
  private readUnevaluated(schema: Json, checked: Json, at: string): void {
    const appliesAnother = IN_PLACE_KEYWORDS.some((keyword) => schema[keyword] !== undefined);
    const properties = schema['unevaluatedProperties'];
    if (properties !== undefined && properties !== true && schema['additionalProperties'] === undefined) {
      const location = `${at}/unevaluatedProperties`;
      if (appliesAnother) this.leaveOut(schema, location);
      else checked['additionalProperties'] = this.readSchema(properties, location, { holder: schema });
    }
    const items = schema['unevaluatedItems'];
    const itemsAreEvaluated = schema['items'] !== undefined && !Array.isArray(schema['items']);
    if (items !== undefined && items !== true && !itemsAreEvaluated) {
      const location = `${at}/unevaluatedItems`;
      if (appliesAnother || schema['contains'] !== undefined || schema['items'] !== undefined) {
        this.leaveOut(schema, location);
      } else checked['items'] = this.readSchema(items, location, { holder: schema });
    }
  }

  /** Every pattern decides which names `additionalProperties` is about, so it goes with a pattern that can't be used. */
  private readPatternProperties(schema: Json, checked: Json, at: string): void {
    const patterns = checked['patternProperties'];
    if (!isRecord(patterns)) return;
    const usable = Object.entries(patterns).filter(([pattern]) => {
      if (isUsablePattern(pattern) && this.isMatched(pattern)) return true;
      this.leaveOut(schema, `${at}/patternProperties/${pointerSegment(pattern)}`);
      return false;
    });
    checked['patternProperties'] = this.readSchemaMap(Object.fromEntries(usable), `${at}/patternProperties`);
    const additional = checked['additionalProperties'];
    const isEnforced = additional === false && usable.length === Object.keys(patterns).length;
    if (additional === undefined || additional === true || isEnforced) return;
    delete checked['additionalProperties'];
    this.leaveOut(schema, `${at}/${writtenKeyword(schema, 'additionalProperties', 'unevaluatedProperties')}`);
  }

  /** Each dependency as "without the property, or as the dependency says". */
  private readDependencies(schema: Json, at: string, beside?: NamesBeside): Json[] {
    const parts: Json[] = [];
    for (const keyword of DEPENDENCY_KEYWORDS) {
      const dependencies = schema[keyword];
      if (dependencies === undefined) continue;
      if (!isRecord(dependencies)) {
        this.leaveOut(schema, `${at}/${keyword}`);
        continue;
      }
      const place = {
        holder: dependencies,
        beside: once(() => this.namesOf({ ...schema, [keyword]: undefined }, beside)),
      };
      for (const [name, dependency] of Object.entries(dependencies)) {
        const needed = isNameList(dependency) ? { required: dependency } : dependency;
        const withProperty = this.readSchema(needed, `${at}/${keyword}/${pointerSegment(name)}`, place);
        const withoutProperty = inEnforcedForm({ properties: Object.fromEntries([[name, false]]) });
        parts.push({ anyOf: [withoutProperty, withProperty] });
      }
    }
    return parts;
  }

  /**
   * `additionalProperties` where other schemas apply to the same object: it holds whatever those take. A name one of
   * them declares passes `additionalProperties: false`, as the documents that extend a closed schema mean it, and the
   * keyword is named as unchecked.
   *
   * @returns the schema of the names it takes, where it takes more than its own
   */
  private limitPropertiesByItself(schema: Json, checked: Json, at: string, beside?: NamesBeside): Json | undefined {
    const additional = checked['additionalProperties'];
    if (additional === undefined || additional === true) return undefined;
    const patterns = patternsOf(checked);
    if (additional === false) {
      const declared = (checked['properties'] ?? {}) as Json;
      const others = [...this.namesOf(schema, beside)].filter((name) => !Object.hasOwn(declared, name));
      const matched = namesMatchedBy(patterns, others);
      // Where that is not known, the schema stays closed, as it is written: open, it would take what it refuses
      const refused = matched ? others.filter((name) => !matched.has(name)) : [];
      if (refused.length > 0) {
        this.leaveOut(schema, `${at}/${writtenKeyword(schema, 'additionalProperties', 'unevaluatedProperties')}`);
        if (patterns.length === 0) {
          delete checked['additionalProperties'];
          return this.onlyNames([...Object.keys(declared), ...refused]);
        }
        checked['properties'] = withProperties(declared, refused, () => true);
      }
    }
    // As a union it isn't read as a strict object, whose refused names another schema can let pass
    if (patterns.length === 0) checked['additionalProperties'] = { anyOf: [additional] };
    return undefined;
  }

  /** An object with no other property than these, once for all schemas that take the same ones. */
  private onlyNames(names: string[]): Json {
    const text = JSON.stringify(names.sort());
    let name = this.nameLists.get(text);
    if (name === undefined) {
      this.definitionCount += 1;
      name = `schema${this.definitionCount}`;
      this.nameLists.set(text, name);
      this.definitions[name] = inEnforcedForm({
        properties: withProperties({}, names, () => true),
        additionalProperties: { anyOf: [false] },
      });
    }
    return { $ref: `#/$defs/${name}` };
  }

  /** The names given, and the properties the schema and those it applies to the same value declare. */
  private namesOf(schema: Json, beside?: NamesBeside): Set<string> {
    const found = new Set(beside?.());
    const schemas = schemasOfSameValue(this.root, schema);
    for (const { properties } of schemas) {
      if (isRecord(properties)) for (const name of Object.keys(properties)) found.add(name);
    }
    this.count(schemas.size + partsOfTexts(found));
    return found;
  }

  private takesNull(schema: Json): boolean {
    const known = new Map<unknown, boolean>();
    const takesIt = takesNull(this.root, schema, known);
    // The first one is the schema itself, which is read here
    this.count(known.size - 1);
    return takesIt;
  }
}

/** Keywords whose schemas are read, and counted, by themselves. */
const HOLDING_KEYWORDS = new Set([
  ...SCHEMA_KEYWORDS,
  ...SCHEMA_LIST_KEYWORDS,
  ...IN_PLACE_KEYWORDS,
  ...DEPENDENCY_KEYWORDS,
  ...READ_APART,
  'properties',
  'patternProperties',
]);

/** How many parts a schema has without the schemas in it: what it lists, and one for every few characters of a text. */
function ownPartsOf(schema: Json): number {
  let parts = 1;
  for (const [keyword, value] of Object.entries(schema)) {
    if (HOLDING_KEYWORDS.has(keyword)) parts += partsOfTexts(Object.keys(isObject(value) ? value : [value]));
    else parts += partsOfTexts([value].flat().map((item) => JSON.stringify(item)));
  }
  return parts;
}

/** So many characters of a text count as one part. */
const CHARACTERS_OF_PART = 32;

function partsOfText(text: string): number {
  return 1 + Math.floor(text.length / CHARACTERS_OF_PART);
}

function partsOfTexts(texts: Iterable<string>): number {
  let parts = 0;
  for (const text of texts) parts += partsOfText(text);
  return parts;
}

/** Schemas that lead to each other by what they apply to the same value, or one that no other leads back to. */
interface LoopGroup {
  /** Whether one of them, or of those they apply to the same value, takes no other property than those it declares. */
  appliesClosed: boolean;
}

/** Which schemas of a document apply themselves to the same value. Each schema is looked at once for all questions. */
class LoopsOfReferences {
  private readonly groups = new Map<unknown, LoopGroup>();
  private readonly order = new Map<Json, number>();
  /** The schemas whose group is not known yet. */
  private readonly open: { schema: Json; appliesClosed: boolean }[] = [];

  constructor(private readonly document: unknown) {}

  /** Whether the target of a `$ref` applies the schema that holds the `$ref`. */
  isInLoop(schema: Json, target: unknown): boolean {
    const group = this.groupOf(target);
    return group !== undefined && group === this.groups.get(schema);
  }

  appliesClosed(schema: unknown): boolean {
    return this.groupOf(schema)?.appliesClosed ?? false;
  }

  private groupOf(schema: unknown): LoopGroup | undefined {
    if (isRecord(schema) && !this.order.has(schema)) this.visit(schema);
    return this.groups.get(schema);
  }

  /** Tarjan's algorithm: the lowest place of a schema that this one leads back to. */
  private visit(schema: Json): number {
    const place = this.order.size;
    this.order.set(schema, place);
    const entry = {
      schema,
      appliesClosed: schema['additionalProperties'] === false || schema['unevaluatedProperties'] === false,
    };
    const start = this.open.push(entry) - 1;
    let lowest = place;
    for (const part of appliedBy(this.document, schema)) {
      if (!isRecord(part)) continue;
      const known = this.order.get(part);
      if (known === undefined) lowest = Math.min(lowest, this.visit(part));
      else if (!this.groups.has(part)) lowest = Math.min(lowest, known);
      entry.appliesClosed ||= this.groups.get(part)?.appliesClosed ?? false;
    }
    if (lowest < place) return lowest;
    const members = this.open.splice(start);
    const group = { appliesClosed: members.some((member) => member.appliesClosed) };
    for (const member of members) this.groups.set(member.schema, group);
    return lowest;
  }
}

/** The parts given, and every part of the document that holds one of them or refers to it. */
function withHolders(root: unknown, parts: ReadonlySet<unknown>): Set<unknown> {
  const holders = new Map<unknown, unknown[]>([[root, []]]);
  const found = new Set(parts);
  // Both grow while they are read
  for (const part of holders.keys()) {
    if (typeof part !== 'object' || part === null) continue;
    for (const inner of [...Object.values(part), targetOf(root, part as Json)]) {
      if (typeof inner !== 'object') continue;
      const known = holders.get(inner);
      if (known) known.push(part);
      else holders.set(inner, [part]);
    }
  }
  for (const part of found) holders.get(part)?.forEach((holder) => found.add(holder));
  return found;
}

/** The names of the properties a schema of the document, and those it applies to the same value, declare. */
export function declaredPropertyNames(document: unknown, schema: unknown): string[] {
  return [...schemasOfSameValue(document, schema)].flatMap(({ properties }) =>
    isRecord(properties) ? Object.keys(properties) : [],
  );
}

/** The schema of a property, from every schema that describes the same object. */
export function declaredProperty(document: unknown, schema: unknown, name: string): unknown {
  const schemas = [...schemasOfSameValue(document, schema)].flatMap(({ properties }) =>
    isRecord(properties) && Object.hasOwn(properties, name) ? [properties[name]] : [],
  );
  return schemas.length === 1 ? schemas[0] : { allOf: schemas };
}

/** Whether a schema of the document, or one it applies to the same value, names the type. */
export function takesType(document: unknown, schema: unknown, type: 'array' | 'object'): boolean {
  return [...schemasOfSameValue(document, schema)].some((part) => [part['type']].flat().includes(type));
}

/** The defaults that a schema of the document, and those it applies to the same value, give. */
export function declaredDefaults(document: unknown, schema: unknown): unknown[] {
  return [...schemasOfSameValue(document, schema)].flatMap((part) =>
    part['default'] === undefined ? [] : [part['default']],
  );
}

/** Whether `null` has the type, and is one of the listed values, of a schema and of those it applies to the same value. */
function takesNull(document: unknown, schema: unknown, known = new Map<unknown, boolean>()): boolean {
  if (!isRecord(schema)) return schema !== false;
  const answer = known.get(schema);
  if (answer !== undefined) return answer;
  // While it is read, for a schema that refers to itself
  known.set(schema, true);
  const takes = (part: unknown): boolean => takesNull(document, part, known);
  const { type, enum: listed, const: only, $ref, allOf, anyOf, oneOf } = schema;
  const takesIt =
    isOfType(null, type) &&
    (!Array.isArray(listed) || listed.includes(null)) &&
    (only === undefined || only === null) &&
    (typeof $ref !== 'string' || takes(schemaAt(document, $ref))) &&
    (!Array.isArray(allOf) || allOf.every(takes)) &&
    [anyOf, oneOf].every((branches) => !Array.isArray(branches) || branches.some(takes));
  known.set(schema, takesIt);
  return takesIt;
}

/** The schema, and every one it applies to the same value. */
function schemasOfSameValue(document: unknown, schema: unknown, found = new Set<Json>()): Set<Json> {
  if (!isRecord(schema) || found.has(schema)) return found;
  found.add(schema);
  for (const part of appliedBy(document, schema)) schemasOfSameValue(document, part, found);
  return found;
}

/** What a schema applies to the same value by itself: a schema, or what stands where one belongs. */
function appliedBy(document: unknown, schema: Json): unknown[] {
  return [
    targetOf(document, schema),
    ...[...COMPOSITION_KEYWORDS].flatMap((keyword) => schema[keyword]),
    ...DEPENDENCY_KEYWORDS.flatMap((keyword) => Object.values(schema[keyword] ?? {})),
  ];
}

/** A value that is found when it is first asked for. */
function once<T>(find: () => T): () => T {
  let found: { value: T } | undefined;
  return () => (found ??= { value: find() }).value;
}

/** Declares each required name that `properties` lacks, with the schema that applies to it. */
function declareRequiredProperties(checked: Json): void {
  const declared = (checked['properties'] ?? {}) as Json;
  const required = (checked['required'] ?? []) as string[];
  const undeclared = required.filter((name) => !Object.hasOwn(declared, name));
  if (undeclared.length === 0) return;
  const matched = namesMatchedBy(patternsOf(checked), undeclared);
  checked['properties'] = withProperties(declared, undeclared, (name) =>
    matched?.has(name) ? true : (checked['additionalProperties'] ?? true),
  );
}

/** Whether JavaScript reads the pattern. */
function isUsablePattern(pattern: unknown): pattern is string {
  return typeof pattern === 'string' && regExpOf(pattern) !== null;
}

/**
 * The pattern as JSON Schema reads it, with Unicode, or without where JavaScript reads it only so, such as `[\w-.]`;
 * null for one it can't read. `z.fromJSONSchema` compiles every pattern without Unicode first, so one that is valid only
 * with it is left out too.
 *
 * Not `createSafeRegExp` and `safeTest`: one gives no pattern where it can be slow, the other no answer for a long text.
 * Here `matchLimitCheck` counts the steps for each text first, so every pattern and every text below the limit is checked.
 */
function regExpOf(pattern: string): RegExp | null {
  const [plain, unicode] = ['', 'u'].map((flags) => {
    try {
      return new RegExp(pattern, flags);
    } catch {
      return null;
    }
  });
  return plain && (unicode ?? plain);
}

/** The usable patterns of `patternProperties`. */
function patternsOf(checked: Json): RegExp[] {
  return Object.keys((checked['patternProperties'] ?? {}) as Json)
    .map(regExpOf)
    .filter((pattern) => pattern !== null);
}

/**
 * The names that one of the patterns matches; undefined where all of them together would take too long. A value that has to
 * have all these names is refused then.
 */
function namesMatchedBy(patterns: RegExp[], names: string[]): Set<string> | undefined {
  if (patterns.length === 0) return new Set();
  const patternProperties = Object.fromEntries(patterns.map(({ source }) => [source, true]));
  const value = Object.fromEntries(names.map((name) => [name, null]));
  if (matchLimitCheck({ patternProperties }, 'zod')?.(value)) return undefined;
  return new Set(names.filter((name) => patterns.some((pattern) => pattern.test(name))));
}

function withProperties(declared: Json, names: string[], schemaOf: (name: string) => unknown): Json {
  return Object.fromEntries([
    ...Object.entries(declared),
    ...names.map((name): [string, unknown] => [name, schemaOf(name)]),
  ]);
}

/** Removes the keywords from the schema and returns them as a schema of their own. */
function takeKeywords(schema: Json, keywords: string[]): Json {
  const taken: Json = {};
  for (const keyword of keywords) {
    if (schema[keyword] === undefined) continue;
    taken[keyword] = schema[keyword];
    delete schema[keyword];
  }
  return taken;
}

/** The same schema, with every limit where `z.fromJSONSchema` reads it. */
function inEnforcedForm(schema: Json): Json {
  const constraints = Object.keys(schema).filter((keyword) => CONSTRAINT_KEYWORDS.has(keyword));
  const readAlone = ['$ref', 'enum', 'const'].find((keyword) => schema[keyword] !== undefined);
  if (readAlone) {
    const beside = constraints.filter((keyword) => keyword !== readAlone);
    const needsNoCheck = (keyword: string): boolean =>
      readAlone !== '$ref' &&
      (COMPOSITION_KEYWORDS.has(keyword) ||
        (keyword === 'type' && listedValues(schema).every((value) => isOfType(value, schema['type']))));
    return beside.every(needsNoCheck) ? comparedAtOnce(schema) : inTwoParts(schema, readAlone, beside);
  }
  const hasLimit = constraints.some((keyword) => LIMIT_KEYWORDS.has(keyword));
  const compositions = constraints.filter((keyword) => COMPOSITION_KEYWORDS.has(keyword));
  const enforced = closedByNames(schema);
  if (schema['type'] === undefined && (hasLimit || compositions.length > 1)) enforced['type'] = EVERY_TYPE;
  const limitsLength = schema['minItems'] !== undefined || schema['maxItems'] !== undefined;
  if (limitsLength && schema['items'] === undefined && schema['prefixItems'] === undefined) enforced['items'] = true;
  if (schema['pattern'] !== undefined || schema['patternProperties'] !== undefined) enforced[IS_FINISHED_HERE] = true;
  return enforced;
}

/** `additionalProperties: false` beside patterns as a limit of the names, whose patterns {@link regExpOf} can read. */
function closedByNames(schema: Json): Json {
  const patterns = Object.keys((schema['patternProperties'] ?? {}) as Json);
  if (schema['additionalProperties'] !== false || patterns.length === 0) return { ...schema };
  const { additionalProperties: _closed, propertyNames, ...open } = schema;
  const taken = {
    anyOf: [
      comparedAtOnce({ enum: Object.keys((schema['properties'] ?? {}) as Json) }),
      ...patterns.map((pattern) => inEnforcedForm({ type: 'string', pattern })),
    ],
  };
  return { ...open, propertyNames: propertyNames === undefined ? taken : { allOf: [propertyNames, taken] } };
}

/**
 * A schema that lists values, so that a value is compared with all of them at once. `z.fromJSONSchema` makes a union of a
 * list with other values than texts, with a schema and a problem for each. A `const` with a list is one literal to it.
 */
function comparedAtOnce(schema: Json): Json {
  const values = listedValues(schema);
  if (values.length === 0) return schema;
  const { enum: listed, ...rest } = schema;
  const isUnion = Array.isArray(listed) && listed.length > 1 && listed.some((value) => typeof value !== 'string');
  return { ...(isUnion ? { ...rest, const: listed } : schema), [IS_FINISHED_HERE]: true };
}

/** A keyword that is read alone and the constraints beside it, as two schemas the value must both match. */
function inTwoParts(schema: Json, readAlone: string, beside: string[]): Json {
  const isConstraint = (keyword: string): boolean => keyword === readAlone || beside.includes(keyword);
  const annotations = Object.entries(schema).filter(([keyword]) => !isConstraint(keyword));
  const rest = Object.fromEntries(beside.map((keyword) => [keyword, schema[keyword]]));
  return {
    ...Object.fromEntries(annotations),
    allOf: [comparedAtOnce({ [readAlone]: schema[readAlone] }), inEnforcedForm(rest)],
  };
}

/** The values the `enum` or `const` of a schema lists; none without either. */
function listedValues(schema: Json): unknown[] {
  if (schema['enum'] !== undefined) return schema['enum'] as unknown[];
  return schema['const'] === undefined ? [] : [schema['const']];
}

function listsNoValueOfItsType(schema: Json): boolean {
  const values = listedValues(schema);
  // A list names `null` for a value that may be null: that says nothing of the type the others have
  const others = values.filter((value) => value !== null);
  const judged = others.length > 0 ? others : values;
  return judged.length > 0 && !judged.some((value) => isOfType(value, schema['type']));
}

/** Whether a value has a type a `type` keyword names; every value has without the keyword. */
function isOfType(value: unknown, type: unknown): boolean {
  if (type === undefined) return true;
  const types = [type].flat();
  if (Number.isInteger(value) && types.includes('integer')) return true;
  return types.includes(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
}

/** The keyword a limit was written as, when a second one can stand for the first. */
function writtenKeyword(schema: Json, keyword: string, alternative: string): string {
  return schema[keyword] === undefined ? alternative : keyword;
}

function asObjectSchema(schema: Json | boolean): Json {
  if (typeof schema === 'object') return schema;
  return schema ? {} : { not: {} };
}

/** The schema a `$ref` of the form `#` or `#/a/b` names in the document. */
function schemaAt(root: unknown, ref: string): unknown {
  if (ref !== '#' && !ref.startsWith('#/')) return undefined;
  let target = root;
  for (const segment of ref.split('/').slice(1)) {
    const name = pointerName(segment);
    if (typeof target !== 'object' || target === null || !Object.hasOwn(target, name)) return undefined;
    target = (target as Json)[name];
  }
  return target;
}

/** The schema that the `$ref` of a part of the document leads to. */
function targetOf(root: unknown, { $ref: ref }: Json): unknown {
  return typeof ref === 'string' ? schemaAt(root, ref) : undefined;
}

function pointerName(segment: string): string {
  let name = segment;
  try {
    name = decodeURIComponent(segment);
  } catch {
    // Not percent-encoded: the segment is the name itself
  }
  return name.replaceAll('~1', '/').replaceAll('~0', '~');
}

function pointerSegment(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

function isNameList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === 'string');
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isRecord(value: unknown): value is Json {
  return isObject(value) && !Array.isArray(value);
}
