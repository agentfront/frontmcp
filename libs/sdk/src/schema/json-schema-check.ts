import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { dynamicRefIn, matchLimitCheck, type MatchLimitCheck } from '@frontmcp/utils';

import { EntrySchemaError } from '../errors/entry-schema.errors';
import type { JsonSchemaObject } from './entry-schema.types';
import {
  AJV_READ_KEYWORDS,
  countedBeside,
  countedForAjv,
  countingItself,
  hasRefs,
  isOfFirstParts,
  mapSchemas,
  noSchemasIn,
  ownKeywordIn,
  plainPartsFirst,
  plainPropertiesFirst,
  READS_IN_A_WORKER,
  READS_OF_ANY_VALUE,
  READS_WITH_ALL_PROBLEMS,
  readsEveryBranch,
  Unchecked,
  withoutProblems,
  withReadLimit,
} from './schema-reads';
import { UNIQUE_ITEMS_KEYWORD, withOwnUniqueItems } from './unique-items';

/** One problem a schema found in a value: where it is, as keys from the root, and what is wrong. */
export interface SchemaIssue {
  path: (string | number)[];
  message: string;
}

/** The problems a JSON Schema finds in a value, or `undefined` when it accepts the value. */
export type JsonSchemaCheck = (value: unknown) => SchemaIssue[] | undefined;

interface AjvError {
  instancePath: string;
  keyword: string;
  params: Record<string, unknown>;
  message?: string;
}

interface AjvEngine {
  opts: { allErrors?: boolean; unevaluated?: boolean; inlineRefs?: number; code: { optimize?: boolean | number } };
  /** What the engine has at an address, the meta-schemas included. */
  schemas: Record<string, { schema: unknown }>;
  refs: Record<string, unknown>;
  _addSchema(schema: unknown, meta: boolean, address: string, validateSchema: boolean, addSchema: boolean): object;
  addFormat(name: string, check: (text: string) => boolean): unknown;
  addKeyword(definition: object): unknown;
  getKeyword(keyword: string): unknown;
  compile(schema: JsonSchemaObject): AjvCheck;
  errorsText(errors: AjvError[] | null | undefined): string;
}

type AjvCheck = ((value: unknown) => boolean) & {
  errors?: AjvError[] | null;
  /** What each `$ref` in it led to: a schema, or what Ajv made of one. */
  schemaEnv: { root: { refs: Record<string, { schema?: unknown } | undefined> } };
};

/** Why a value does not match its schema: as the message of the validator, and as its problems. */
interface Refusal {
  errorMessage: string;
  issues: SchemaIssue[];
}

const DOES_NOT_MATCH = 'does not match the schema';
/** What a check says of a value that breaks its schema where it does not name the problems. */
const BROKEN: Refusal = { errorMessage: `data ${DOES_NOT_MATCH}`, issues: [{ path: [], message: DOES_NOT_MATCH }] };

/** What a validator finds in a value: nothing, why it does not match, or that it was not checked to its end. */
type Verdict = undefined | Refusal | Unchecked;

/**
 * Ajv's pattern for the `format` `url`, with one way to read a user and a password: `\S+@`, which has all that `\S+:\S*@` has.
 * For a text without spaces, its steps grow only as the text does, so a url can have any length.
 */
export const URL_PATTERN =
  /^(?:https?|ftp):\/\/(?:\S+@)?(?:(?!(?:10|127)(?:\.\d{1,3}){3})(?!(?:169\.254|192\.168)(?:\.\d{1,3}){2})(?!172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})(?:[1-9]\d?|1\d\d|2[01]\d|22[0-3])(?:\.(?:1?\d{1,2}|2[0-4]\d|25[0-5])){2}(?:\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4]))|(?:(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)(?:\.(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)*(?:\.(?:[a-z\u{00a1}-\u{ffff}]{2,})))(?::\d{2,5})?(?:\/[^\s]*)?$/iu;

/** How many problems a check names, with one for the number of the others, and how many characters of paths. */
const MAX_PROBLEMS = 20;
const MAX_PATH_CHARACTERS = 100_000;
const MAX_CHARACTERS_READ = 10 * MAX_PATH_CHARACTERS;
/** Of a value that breaks its schemas more often, a check names no problem. */
const MAX_FAILURES = 100_000;

/** Up to so many parts of a keyword, Ajv can write the code for each into that for the one before. */
const MOST_PARTS_IN_EACH_OTHER = 50;

/** Ajv writes a schema with more keywords than these once, and not again for each `$ref` to it. */
const KEYWORDS_OF_A_SMALL_SCHEMA = 20;

const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

/**
 * A check of values against `schema`, with the MCP SDK's own JSON Schema validator: Ajv on Node, `@cfworker/json-schema`
 * in a browser or Worker build (see @frontmcp/protocol). Each schema has a validator of its own, because one keeps the
 * schemas it compiled under their `$id`: a second schema of the same `$id` would get the first one's check.
 *
 * A value with a text above a limit of `matchLimitCheck` is refused before the validator matches any of its texts.
 */
export function compileJsonSchemaCheck(schema: JsonSchemaObject): JsonSchemaCheck {
  const { limit, check } = compileJsonSchemaSteps(schema);
  return limit ? (value) => limit(value) ?? check(value) : check;
}

/** The two steps of {@link compileJsonSchemaCheck}: `check` counts nothing, so it is only for what `limit` lets through. */
export function compileJsonSchemaSteps(schema: JsonSchemaObject): { limit?: JsonSchemaCheck; check: JsonSchemaCheck } {
  const validatorProvider = new AjvJsonSchemaValidator();
  const unmatchedIn = matchLimitOf(schema, validatorProvider);
  const limit: JsonSchemaCheck = (value) => {
    const unmatched = unmatchedIn?.(value);
    return unmatched && [{ path: unmatched.path, message: unmatched.message }];
  };
  return { ...(unmatchedIn ? { limit } : {}), check: compileUncounted(schema, validatorProvider) };
}

/** `matchLimitCheck` for the way the validator of this build goes through a value. */
export function matchLimitOf(schema: unknown, validator: AjvJsonSchemaValidator): MatchLimitCheck | undefined {
  return matchLimitCheck(schema, 'ajv' in validator ? 'ajv' : 'cfworker');
}

/**
 * `schema` with an `$id` that Ajv takes. It has the meta-schemas at their addresses, and takes no other schema there. One with
 * such an address, written in place of `$schema`, gets another in the same place: its relative `$ref`s lead where they did.
 */
export function withFreeId(schema: JsonSchemaObject, validator: AjvJsonSchemaValidator): JsonSchemaObject {
  const { $id } = schema;
  if (!('ajv' in validator) || typeof $id !== 'string') return schema;
  const { schemas, refs } = engineFor(schema, validator);
  const address = $id.replace(/#\/?$/, '');
  return schemas[address] || refs[address] ? { ...schema, $id: `${address}-of-this-tool` } : schema;
}

/** The validator of the MCP SDK has an engine for each dialect. */
function engineFor(schema: unknown, validator: AjvJsonSchemaValidator): AjvEngine {
  return (validator as unknown as { _engineFor(schema: unknown): AjvEngine })._engineFor(schema);
}

function compileUncounted(schema: JsonSchemaObject, validatorProvider: AjvJsonSchemaValidator): JsonSchemaCheck {
  const judge = compileVerdict(schema, validatorProvider);
  return (value) => {
    const verdict = judge(value);
    return verdict instanceof Unchecked ? [uncheckedIssue(verdict)] : verdict?.issues;
  };
}

function uncheckedIssue({ reason, place }: Unchecked): SchemaIssue {
  return { path: place === undefined ? [] : [place], message: `the value is not checked: ${reason}` };
}

/**
 * What the validator of this build finds in a value. Ajv finds every problem of a value up to a number of reads. Above
 * that, it says first whether the value matches, then what its first problems are. Where a schema has references, the
 * reads have a limit.
 *
 * @throws EntrySchemaError for a schema that this build cannot check: {@link refuseDynamicRef}, {@link ownKeywordIn},
 *   {@link refuseUncountedTargets}
 */
export function compileVerdict(
  given: JsonSchemaObject,
  validatorProvider: AjvJsonSchemaValidator,
): (value: unknown) => Verdict {
  if (!('ajv' in validatorProvider)) return compileForWorker(given, validatorProvider);
  const own = ownKeywordIn(given);
  if (own)
    throw new EntrySchemaError(`A JSON Schema with the keyword ${own} cannot be checked: a check adds it itself.`);
  const schema = withOwnUniqueItems(given);
  const limit = hasRefs(schema) ? READS_OF_ANY_VALUE : Infinity;

  const checkAll = compileWithAjv(countedForAjv(schema).schema, validatorProvider, { allErrors: true });
  const first = lazily(() => plainPartsFirst(schema));
  const checkFirst = lazily(() => compileToFirst(countedForAjv(first()).schema, plainPartsFirst));
  const quiet = lazily(() => {
    const { schema: counted, counting } = countedForAjv(withoutProblems(first()));
    const check = compileToFirst(counted, (known) => withoutProblems(plainPartsFirst(known)));
    return { check, limits: { limit, counting } };
  });
  return (value) => {
    const all = withReadLimit(value, { limit: READS_WITH_ALL_PROBLEMS }, () => checkAll(value));
    if (!(all instanceof Unchecked)) return all.result;
    const { check, limits } = quiet();
    const broken = check && unlessAjvFails(() => withReadLimit(value, limits, () => check(value)));
    if (!broken) {
      const whole = withReadLimit(value, limits, () => checkAll(value));
      return whole instanceof Unchecked ? whole : whole.result;
    }
    if (broken instanceof Unchecked) return broken;
    if (!broken.result) return undefined;
    if (broken.failures <= MAX_FAILURES) {
      const named = unlessAjvFails(() => withReadLimit(value, { limit }, () => checkFirst()?.(value)));
      if (named && !(named instanceof Unchecked) && named.result) return named.result;
    }
    return { ...BROKEN, issues: [{ path: broken.result.issues[0]?.path ?? [], message: DOES_NOT_MATCH }] };
  };
}

/** A check with Ajv that stops at the first problem, if Ajv can compile it: {@link unlessAjvFails}. */
function compileToFirst(
  schema: unknown,
  change: (known: unknown) => unknown,
): ((value: unknown) => Refusal | undefined) | undefined {
  return unlessAjvFails(() => compileWithAjv(schema, new AjvJsonSchemaValidator(), { allErrors: false, change }));
}

/**
 * Where Ajv stops at the first problem, it cannot compile an object with a thousand properties and more, as it writes the
 * code for each into that for the one before. And its code for some schemas with an `unevaluated...` keyword throws. The
 * check then goes on to find every problem, with the limit of the schema.
 */
function unlessAjvFails<Result>(run: () => Result): Result | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

function lazily<Value>(make: () => Value): () => Value {
  let made: { value: Value } | undefined;
  return () => (made ??= { value: make() }).value;
}

/** @param options - `change` is what was done to `schema`, for the meta-schemas that a `$ref` can lead to */
function compileWithAjv(
  schema: unknown,
  validatorProvider: AjvJsonSchemaValidator,
  { allErrors, change = (known) => known }: { allErrors: boolean; change?: (known: unknown) => unknown },
): (value: unknown) => Refusal | undefined {
  const own = schema as JsonSchemaObject;
  const engine = engineFor(own, validatorProvider);
  engine.opts.allErrors = allErrors;
  engine.opts.inlineRefs = KEYWORDS_OF_A_SMALL_SCHEMA;
  // Draft-07 has no such option
  engine.opts.unevaluated &&= readsEveryBranch(schema);
  for (const definition of [...AJV_READ_KEYWORDS, UNIQUE_ITEMS_KEYWORD]) {
    if (!engine.getKeyword(definition.keyword)) engine.addKeyword(definition);
  }
  engine.addFormat('url', (text) => !/\s/.test(text) && URL_PATTERN.test(text));
  checkBesideAbsentParts(engine);
  // With an `unevaluated...` keyword, Ajv's code can throw after a problem: here, nothing else would then check the value
  if (!allErrors || !engine.opts.unevaluated) writeManyPartsInARow(engine);
  writeManyBranchesInARow(engine);
  if (!allErrors) {
    // It takes longer than all else, for code that runs for large values only
    engine.opts.code.optimize = false;
    forgetItemsOfContains(engine);
  }
  const counted = hasRefs(schema) ? countMetaSchemas(engine, change) : [];
  const { $schema } = own;
  // Not what the engine has under its `$id`: for one that it knows, such as that of a meta-schema, this throws
  const validate = engine.compile(own);
  if (hasRefs(schema)) refuseUncountedTargets(validate, [schema, ...counted]);
  const isRead = $schema === undefined || $schema === DRAFT_2020_12;
  return (value) => {
    if (validate(value)) return undefined;
    const errors = validate.errors ?? [];
    const named = allErrors ? firstOf(errors) : firstOf(deepest(errors), ajvProblem);
    const errorMessage = engine.errorsText(named);
    const issues = isRead ? named.map(ajvIssue) : messageIssues(errorMessage);
    const others = errors.length - named.length;
    if (!allErrors || others === 0) return { errorMessage, issues };
    const more = `${others} more ${others === 1 ? 'problem is' : 'problems are'} not named`;
    return { errorMessage: `${errorMessage}, ${more}`, issues: [...issues, { path: [], message: more }] };
  };
}

/**
 * Has the engine count the reads of the meta-schemas that it knows, as a `$ref` can lead to one. Each copy is made when Ajv
 * first asks for its address, and is then in the list that this gives.
 */
function countMetaSchemas(engine: AjvEngine, change: (known: unknown) => unknown): unknown[] {
  const counted: unknown[] = [];
  for (const [address, { schema: known }] of Object.entries(engine.schemas)) {
    const get = lazily(() => {
      const { schema } = countedBeside(change(withOwnUniqueItems(known)));
      counted.push(schema);
      return engine._addSchema(schema, false, address, false, false);
    });
    for (const place of [engine.schemas, engine.refs]) Object.defineProperty(place, address, { get });
  }
  return counted;
}

/** @throws EntrySchemaError for a `$ref` to a part of `schemas` whose reads are not counted: {@link noSchemasIn} */
function refuseUncountedTargets(validate: AjvCheck, schemas: unknown[]): void {
  const uncounted = new Set(schemas.flatMap((schema) => [...noSchemasIn(schema)]));
  const targets = Object.values(validate.schemaEnv.root.refs);
  if (targets.some((target) => uncounted.has(target) || uncounted.has(target?.schema))) {
    throw new EntrySchemaError(
      'A JSON Schema cannot be checked with a $ref to the value of a const or an enum, or to all schemas of a keyword ' +
        'such as $defs. Refer to one schema, as in #/$defs/name.',
    );
  }
}

/**
 * Where Ajv stops at the first problem, it goes on after a keyword only if that found its parts right, and it takes a
 * tuple without its items, or an object without names, for not right. Then nothing checks what stands beside it.
 * So it goes on after these keywords in any case: a problem that they find is kept.
 */
function checkBesideAbsentParts(engine: AjvEngine): void {
  // Draft-07 has the tuple in `items`
  for (const keyword of ['prefixItems', 'items', 'propertyNames']) {
    changeCodeOf(engine, keyword, (context) => (context.ok = () => undefined));
  }
}

/**
 * Where Ajv stops at the first problem, as it always does in `not` and `if`, it writes the code for each part of a keyword
 * into that for the one before. With many parts, that takes too long. So it goes on after each of them here: a problem
 * that one finds is kept.
 */
function writeManyPartsInARow(engine: AjvEngine): void {
  for (const keyword of ['allOf', 'properties', 'dependentSchemas']) {
    changeCodeOf(engine, keyword, (context) => {
      if (hasManyParts(context)) context.ok = () => undefined;
    });
  }
  for (const keyword of ['patternProperties', 'dependentRequired', 'dependencies']) {
    changeCodeOf(engine, keyword, (context) => {
      const { it, subschema } = context;
      if (it.allErrors || !hasManyParts(context)) return undefined;
      context.ok = () => undefined;
      context.subschema = (part, valid) => subschema.call(context, { ...part, allErrors: false }, valid);
      it.allErrors = true;
      return () => (it.allErrors = false);
    });
  }
}

const hasManyParts = ({ schema }: CodeContext): boolean => Object.keys(schema).length > MOST_PARTS_IN_EACH_OTHER;

/** The same for `oneOf`, whose branches Ajv always writes so. */
function writeManyBranchesInARow(engine: AjvEngine): void {
  const oneOf = engine.getKeyword('oneOf') as { code(context: CodeContext): void };
  const { code } = oneOf;
  oneOf.code = (context) => {
    if (!hasManyParts(context)) return code(context);
    const { gen } = context;
    const [fits, isOpen, passing] = [false, true, null].map((start) => gen.let('oneOf', start));
    const valid = gen.name('_valid');
    context.setParams({ passing });
    // As in Ajv's own code, none is read after a second one that fits
    Object.keys(context.schema).forEach((_, branch) => {
      gen.if(isOpen, () => {
        const inner = context.subschema({ keyword: 'oneOf', schemaProp: branch, compositeRule: true }, valid);
        const isSecond = () => [fits, isOpen].forEach((name) => gen.assign(name, false));
        gen.if(valid, () =>
          gen.if(fits, isSecond, () => {
            gen.assign(fits, true);
            context.mergeEvaluated(inner, valid.constructor);
          }),
        );
      });
    });
    context.result(
      fits,
      () => context.reset(),
      () => context.error(true),
    );
  };
}

/** Ajv keeps why each item is not one that `contains` asks for, up to the end of the list. This keeps none of that. */
function forgetItemsOfContains(engine: AjvEngine): void {
  changeCodeOf(engine, 'contains', (context) => {
    const { subschema } = context;
    context.subschema = (part, valid) => {
      const inner = subschema.call(context, part, valid);
      context.reset();
      return inner;
    };
  });
}

/** What Ajv gives a keyword to write its code with. */
interface CodeContext {
  /** The value of the keyword */
  schema: object;
  it: { allErrors?: boolean };
  gen: {
    name(prefix: string): object;
    let(prefix: string, value: unknown): object;
    if(condition: object, then: () => void, otherwise?: () => void): void;
    assign(name: object, value: unknown): void;
  };
  ok(condition: unknown): void;
  subschema(part: object, valid: unknown): unknown;
  mergeEvaluated(inner: unknown, nameClass: unknown): void;
  setParams(params: object): void;
  result(valid: object, onSuccess: () => void, onFailure: () => void): void;
  error(isAdded: boolean): void;
  reset(): void;
}

/** @param change - Gives what to do after the code was written, if anything */
function changeCodeOf(
  engine: AjvEngine,
  keyword: string,
  change: (context: CodeContext) => (() => void) | undefined | void,
): void {
  const definition = engine.getKeyword(keyword) as { code?(context: CodeContext, ...rest: unknown[]): void } | boolean;
  if (typeof definition !== 'object' || !definition.code) return;
  const { code } = definition;
  definition.code = (context, ...rest) => {
    const end = change(context);
    code(context, ...rest);
    end?.();
  };
}

/** The problems at the deepest place: that is the part that fits no branch. */
function deepest(all: AjvError[]): AjvError[] {
  const errors = all.filter((error) => !isOfFirstParts(error));
  const depth = errors.reduce((longest, { instancePath }) => Math.max(longest, instancePath.length), 0);
  return errors.filter(({ instancePath }) => instancePath.length === depth);
}

/** The first problems, as many as a check names. Two with the same key count as one: several branches can say the same. */
function firstOf(errors: AjvError[], keyOf?: (error: AjvError) => unknown): AjvError[] {
  const named = new Map<unknown, AjvError>();
  const most = errors.length > MAX_PROBLEMS ? MAX_PROBLEMS - 1 : MAX_PROBLEMS;
  let characters = 0;
  let charactersRead = 0;
  for (const error of errors) {
    const length = error.instancePath.length + (propertyOf(error)?.length ?? 0);
    charactersRead += length;
    if (named.size === most || (named.size > 0 && charactersRead > MAX_CHARACTERS_READ)) break;
    const key = keyOf ? keyOf(error) : error;
    if (named.has(key)) continue;
    characters += length;
    if (named.size > 0 && characters > MAX_PATH_CHARACTERS) break;
    named.set(key, error);
  }
  return [...named.values()];
}

const ajvProblem = (error: AjvError): string => JSON.stringify(ajvIssue(error));

function compileForWorker(
  given: JsonSchemaObject,
  validatorProvider: AjvJsonSchemaValidator,
): (value: unknown) => Verdict {
  refuseDynamicRef(given);
  const schema = mapSchemas(given, asWorkersRead) as JsonSchemaObject;
  const compile = (own: unknown) => {
    const validate = validatorProvider.getValidator(own as Parameters<AjvJsonSchemaValidator['getValidator']>[0]);
    return (value: unknown): Refusal | undefined => {
      const { valid, errorMessage = '' } = validate(withoutUndefined(value));
      return valid ? undefined : { errorMessage, issues: messageIssues(errorMessage) };
    };
  };
  if (!hasRefs(schema)) return compile(schema);

  const { schema: counted, counting } = countingItself(plainPropertiesFirst(schema));
  const check = compile(counted);
  return (value) => {
    const checked = withReadLimit(value, { limit: READS_IN_A_WORKER, counting }, () => check(value));
    return checked instanceof Unchecked ? checked : checked.result;
  };
}

/**
 * @throws EntrySchemaError for a `$dynamicRef` that `@cfworker/json-schema` comes to: it does not know that keyword, so
 *   whatever stands there would pass
 */
function refuseDynamicRef(schema: JsonSchemaObject): void {
  const dynamicRef = dynamicRefIn(schema, 'cfworker');
  if (dynamicRef === undefined) return;
  if (typeof dynamicRef !== 'string') throw new EntrySchemaError('The $dynamicRef of a JSON Schema must be a text.');
  throw new EntrySchemaError(
    `A JSON Schema with the $dynamicRef ${JSON.stringify(dynamicRef)} cannot be checked in a Worker or a browser. ` +
      'Refer to the schema with $ref.',
  );
}

/**
 * A schema in the form that `@cfworker/json-schema` checks as Ajv does. With `maxContains` and no `minContains`, it would
 * take a list without any item that `contains` asks for.
 */
function asWorkersRead(schema: Record<string, unknown>): Record<string, unknown> {
  const isLimited = schema['contains'] !== undefined && schema['maxContains'] !== undefined;
  return isLimited ? { minContains: 1, ...schema } : schema;
}

/**
 * `value` without the properties that are `undefined`, which JSON leaves out: `@cfworker/json-schema` throws at one, and
 * takes it for a `required` property.
 */
function withoutUndefined(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(withoutUndefined);
  const defined = Object.entries(value).filter(([, part]) => part !== undefined);
  return Object.fromEntries(defined.map(([key, part]) => [key, withoutUndefined(part)]));
}

function propertyOf({ params }: AjvError): string | undefined {
  const property = params['missingProperty'] ?? params['additionalProperty'];
  return typeof property === 'string' ? property : undefined;
}

function ajvIssue(error: AjvError): SchemaIssue {
  const path: (string | number)[] = error.instancePath.split('/').slice(1).map(unescapePointerSegment);
  const property = propertyOf(error);
  if (property !== undefined) path.push(property);
  return { path, message: error.message ?? `must pass "${error.keyword}"` };
}

/** The issues of a `<#/pointer>: <problem>; ...` message, as `@cfworker/json-schema` reports them. */
function messageIssues(errorMessage: string): SchemaIssue[] {
  return errorMessage.split('; #').map((part, index) => {
    const entry = index === 0 ? part : `#${part}`;
    const separator = entry.indexOf(': ');
    if (!entry.startsWith('#') || separator < 0) return { path: [], message: entry };
    const pointer = entry.slice(1, separator);
    return { path: pointer.split('/').slice(1).map(unescapePointerSegment), message: entry.slice(separator + 2) };
  });
}

function unescapePointerSegment(segment: string): string | number {
  const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
  return /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : key;
}
