import { z as realZ } from 'zod';
import type { $ZodCheck, $ZodIssue, $ZodType, $ZodTypeDef, ParsePayload } from 'zod/v4/core';

import { LAZY_TARGET, type LazyZodSchema } from './lazy-schema';

type Zod = $ZodType['_zod'];
type Run = Zod['run'];
type Shape = Record<PropertyKey, $ZodType>;
type Issues = ParsePayload['issues'];
type Def = $ZodTypeDef & { checks?: $ZodCheck[] } & Record<string, $ZodType | $ZodType[] | undefined>;

/** What one parse with a copy notes. */
export interface Reading {
  /** The loops over items or fields that ended at a wrong one. After one, "no problem" is no answer. */
  ended: number;
  /** The parts being run whose problems the schema around them can drop, to take another value. */
  dropping: number;
  /** Those whose problems a function of the host can get, see {@link isSeen}. */
  seen: number;
  /** Those in a pipe to a transform, which gets the problems too. It is called after unknown keys only. */
  piped: number;
  /** Those in a pipe to another schema: Zod can lose the unknown keys on the way, and take the value. */
  handedOn: number;
  /** Those of a recursive schema. Zod gives what it made of a value to all its places, so it has to fit each of them. */
  shared: number;
  /** Whether there was a function of the host or a pipe, and whether problems for one were left out. */
  isAsked: boolean;
  isCut: boolean;
  /** How many copies are being run inside of each other. */
  depth: number;
  /** Whether the copy has no answer for this value, see {@link giveUp}, and whether that holds for every value. */
  isGivenUp: boolean;
  hasNoCopy: boolean;
  /** What the problems count so far, see {@link MOST_WEIGHT}. */
  weight: number;
  /** Whether the value has too many levels for the copy, and is refused. */
  isTooDeep: boolean;
}

export const newReading = (): Reading => ({
  ended: 0,
  dropping: 0,
  seen: 0,
  piped: 0,
  handedOn: 0,
  shared: 0,
  isAsked: false,
  isCut: false,
  depth: 0,
  isGivenUp: false,
  hasNoCopy: false,
  isTooDeep: false,
  weight: 0,
});

type CopyPart = (part: $ZodType) => $ZodType;
type Noted = 'dropping' | 'seen' | 'piped' | 'handedOn' | 'shared';

/** A function of the host gets up to this many problems of a large value. With more, it is not called. */
const MOST_SEEN = 4_000;

/**
 * How many problems of a recursive schema {@link isForHost} keeps: fewer the more levels they are down. Above this count
 * only the first ones stay, and no other item is read.
 */
const MOST_WEIGHT = 4_000_000;
/** What a problem without a path counts. */
const WEIGHT_OF_PROBLEM = 20;

/** So many copies run inside of each other at most: 250 levels of an object in an optional field, or 166 of any JSON. */
const MOST_DEPTH = 500;
/** So many calls with so many arguments take more of the stack than these copies. An engine can refuse more in one call. */
const CALLS_OF_ROOM = 2;
const ARGUMENTS_OF_ROOM = 40_000;

/** Where the context of such a parse holds its {@link Reading}. */
export const READING = Symbol('reading');

const readingOf = (ctx: object) => (ctx as { [READING]: Reading })[READING];

/** Where a schema holds the one of its items, as many as the value has, and where those of its other parts. */
const ITEMS = ['element', 'valueType', 'rest', 'catchall'];
const PARTS = ['innerType', 'left', 'right', 'options'];

/** The kinds of schemas that can drop the problems of a part, and the values they do it for. */
const IS_DROPPING: Record<string, ((value: unknown) => boolean) | undefined> = {
  union: () => true,
  catch: () => true,
  // It does so for the value that its part takes for a missing one
  optional: (value) => value === undefined,
};

/** By the internals of the original, which a stand-in of lazyZ shares with the schema it stands for. Null: no copy. */
const copies = new WeakMap<object, $ZodType | null>();

/** Thrown for a schema that has no copy, but never in a parse: see {@link lateCopyOf}. */
const NO_COPY = new Error('the schema has no copy');

/**
 * A copy of a schema that gives the same data, and names only the first wrong item of a list or a record, and the first
 * wrong field of an object, or more where a function of the host can get them, see {@link isForHost}. The schema itself
 * stays as it is: its owner can use it at the same time. A part of it that needs all problems is not copied, see
 * {@link needsAllProblems}. None for a schema that Zod cannot build again, for a compiled one, for one with a part of a
 * Zod before 4.6.1 or with a replaced function.
 */
export function namingFirstProblems<S extends $ZodType>(schema: S): S | undefined {
  try {
    return copyOf(schema) as S;
  } catch {
    return undefined;
  }
}

/** Whether the stack has room for a copy, which needs more of it than the schema itself. */
export function hasRoom(): boolean {
  try {
    const call = (calls: number): unknown =>
      calls > 0 && Reflect.apply(() => call(calls - 1), undefined, Array(ARGUMENTS_OF_ROOM));
    call(CALLS_OF_ROOM);
    return true;
  } catch {
    return false;
  }
}

/** The answer for a value with more levels than a copy reads. */
export const refusalOfLevels = (): realZ.ZodSafeParseError<never> =>
  realZ
    .custom<never>(() => false, 'the value has too many levels')
    .safeParse(undefined) as realZ.ZodSafeParseError<never>;

/** Leaves the copy of a schema out from now on. */
export const forgetCopy = (schema: $ZodType): void => void copies.set(schema._zod, null);

/** Whether an error can come from the copy, which needs more of the stack. All else is thrown by the schema itself too. */
export const isStackError = (error: unknown): boolean =>
  error instanceof Error && /call stack|too much recursion/.test(error.message);

/** The copy of a part that a parse first comes to. Without one, the parse is given up there. */
function lateCopyOf(schema: $ZodType): $ZodType {
  try {
    return copyOf(schema);
  } catch {
    return withRun(schema, (payload, ctx) => {
      readingOf(ctx).hasNoCopy = true;
      return giveUp(readingOf(ctx), payload);
    });
  }
}

function copyOf(schema: $ZodType): $ZodType {
  const known = copies.get(schema._zod);
  if (known) return known;
  if (known === null) throw NO_COPY;
  // For a part that leads back to this schema before its copy is there
  const later = realZ.lazy(() => lateCopyOf(schema) as realZ.ZodType);
  copies.set(schema._zod, later);
  try {
    const copy = newCopyOf(schema);
    copies.set(schema._zod, copy);
    return copy;
  } catch {
    copies.set(schema._zod, null);
    throw NO_COPY;
  }
}

function newCopyOf(schema: $ZodType): $ZodType {
  const original = schema._zod;
  if (isOlder(original) || isCompiled(original)) throw NO_COPY;

  const def = original.def as Def;
  const loop: Loop = newLoop();
  const parts: PropertyDescriptorMap = {};
  const keep = (key: string, value: unknown) =>
    (parts[key] = { value, configurable: true, enumerable: true, writable: true });

  for (const key of ITEMS) {
    const item = def[key] as $ZodType | undefined;
    // Zod names no place in a set, so the other side of an intersection can take a problem of its items: it gets all
    if (item) keep(key, def.type === 'set' ? copyOf(item) : itemOf(loop, copyOf(item)));
  }
  const isDropping = IS_DROPPING[def.type];
  const isOfSides = def.type === 'intersection';
  const copyPart = (part: $ZodType) => {
    if (isDropping) return noted('dropping', copyOf(part), isDropping);
    return isOfSides ? sideOf(loop, copyOf(part)) : copyOf(part);
  };
  for (const key of PARTS) {
    const part = def[key];
    if (part) keep(key, Array.isArray(part) ? part.map(copyPart) : copyPart(part));
  }
  const copyField = (field: $ZodType) => fieldOf(loop, copyOf(field));
  const lateField = (field: $ZodType) => fieldOf(loop, lateCopyOf(field));
  if (def['items']) keep('items', (def['items'] as $ZodType[]).map(copyField));
  if (def.type === 'object') keep('shape', fieldsOf(def as unknown as { shape: Shape }, copyField, lateField));
  if (def['out']) keep('out', nextOf(copyOf(def['out'] as $ZodType)));
  if (def.type === 'lazy') keep('getter', () => lateCopyOf((original as unknown as { innerType: $ZodType }).innerType));
  if (def['keyType']) {
    const key = copyOf(def['keyType'] as $ZodType);
    // A loose record takes a wrong key, and one with a list of its keys names all others in one problem
    if (def.type === 'record' && (def['mode'] as unknown) !== 'loose' && !key._zod.values) {
      keep('keyType', keyOf(loop, key));
    }
    // A key and a value of a recursive schema can be one object, which Zod gives to both only for one schema
    if (def.type === 'map') keep('keyType', key);
  }
  if (Object.keys(parts).length === 0) return isOfJsonSchema(original) ? endingEarly(schema) : schema;
  if (needsAllProblems(original)) {
    if (isRecursive(schema)) throw NO_COPY;
    return schema;
  }

  const from = def['in'] as $ZodType | undefined;
  if (from && from._zod.def.type !== 'transform') {
    const isLast = (def['out'] as $ZodType)._zod.def.type === 'transform';
    keep('in', noted(isLast ? 'piped' : 'handedOn', copyOf(from)));
  } else if (from) keep('in', copyOf(from));

  const { _cachedInner, ...own } = Object.getOwnPropertyDescriptors(def);
  const build = (changed: PropertyDescriptorMap) =>
    new original.constr(Object.defineProperties({}, { ...own, ...changed })) as $ZodType;
  // A problem names the schema that found it, and the one with the check that did: a host can compare it with its own
  const named = (schema as { [LAZY_TARGET]?: LazyZodSchema })[LAZY_TARGET]?.materialize() ?? schema;
  const nameIt = ({ issues }: ParsePayload) => {
    for (const issue of issues as { inst?: unknown; schema?: unknown }[]) {
      if (issue.inst === copy) issue.inst = named;
      if (issue.schema === copy) issue.schema = named;
    }
  };
  let hasLateNames = false;
  const seen = def.checks?.some(isSeen) && checksAfter(nameIt, def.checks, () => (hasLateNames = true));
  if (seen) keep('checks', seen);
  const copy = build(parts);
  if (isReplaced(original, copy._zod, build(emptied(parts))._zod)) throw NO_COPY;
  if (def.type === 'object' || isOfSides || def['items'] || ITEMS.some((key) => def[key])) {
    // An item can start another loop of the same schema
    around(copy._zod, () => {
      const outer = { ...loop };
      Object.assign(loop, newLoop());
      return () => Object.assign(loop, outer);
    });
  }
  const { run, parse } = copy._zod;
  if (isDropping && run !== parse) {
    // Its checks would run on the value that it takes in the place of one that was not read to the end
    copy._zod.parse = (payload, ctx) =>
      readAfter(parse(payload, ctx), (result) => {
        if (readingOf(ctx).isGivenUp) giveUp(readingOf(ctx), result);
      });
  }
  const finish = (reading: Reading, result?: ParsePayload) => {
    if (hasLateNames) reading.isGivenUp = reading.hasNoCopy = true;
    if (!result) return;
    if (result.issues.length > 0) nameIt(result);
    if (reading.isGivenUp) giveUp(reading, result);
  };
  copy._zod.run = (payload, ctx) => {
    const reading = readingOf(ctx);
    if (reading.isGivenUp) return giveUp(reading, payload);
    // A missing value has no levels
    if (reading.depth >= MOST_DEPTH && payload.value !== undefined) {
      reading.isTooDeep = true;
      return giveUp(reading, payload);
    }
    reading.depth++;
    try {
      // Zod changes `parse` in the first parse
      const result = (run === parse ? copy._zod.parse : run)(payload, ctx);
      // The promise is given on as it is: see `notedRun`
      if (result instanceof Promise) {
        void result.then(
          (done) => finish(reading, done),
          () => finish(reading),
        );
      } else finish(reading, result);
      return result;
    } finally {
      reading.depth--;
    }
  };
  if (seen) copy._zod.run = notedRun('seen', copy._zod.run);
  if (isRecursive(schema)) copy._zod.run = notedRun('shared', copy._zod.run);
  return copy;
}

function isOlder({ version: { major, minor, patch } }: Zod): boolean {
  return major < 4 || (major === 4 && (minor < 6 || (minor === 6 && patch < 1)));
}

/** By `zod/compile`, which sets a post-processor for all schemas, or by `z.compile()`. */
function isCompiled({ run }: Zod): boolean {
  return '__originalRun' in run || Boolean((realZ.config() as { postProcessor?: unknown }).postProcessor);
}

/**
 * Whether a function of the host can see the problems of the schema even after a wrong type: it has to get all of them, as
 * it can count them or take them away. An intersection that is not sure to merge what its sides make of a value in the
 * same way is here as well.
 */
function needsAllProblems({ def, traits }: Zod): boolean {
  const { type, left, right, catchValue, checks = [] } = def as Def;
  if (!isOfZod(traits) || !checks.every(isHarmless)) return true;
  if (type === 'catch') return !(catchValue as unknown as Record<string, unknown>)['~constantCatch'];
  return type === 'intersection' && ![left, right].every((side) => isSureToMerge(side as $ZodType));
}

/** The functions of `z.fromJSONSchema()` that name every repeated item of a list, and every wrong name of an object. */
let ofJsonSchema: (string | undefined)[] | undefined;

function isOfJsonSchema({ def }: Zod): boolean {
  const { type, checks = [] } = def as Def;
  if (type !== 'transform' || checks.length !== 1) return false;
  ofJsonSchema ??= ([{ uniqueItems: true }, { propertyNames: {} }] as const).map((schema, index) => {
    const made = realZ.fromJSONSchema({ type: index === 0 ? 'array' : 'object', ...schema })._zod.def as Def;
    return sourceOf((made['in'] as $ZodType)._zod.def.checks?.[0]);
  });
  return ofJsonSchema.includes(sourceOf(checks[0]));
}

const sourceOf = (check?: $ZodCheck) => check && String(check._zod.check);

const ENDED = new Error('the function has named enough problems');

/** The schema with such a function, which ends at its first problem. For a function of the host, at one it cannot get. */
function endingEarly(schema: $ZodType): $ZodType {
  const { constr, def } = schema._zod;
  const [{ _zod: own }] = def.checks as [$ZodCheck];
  // Of the run that goes on: such a function never waits
  let reading: Reading;
  const check = (payload: ParsePayload<never>) => {
    const { issues } = payload;
    const isAsked = reading.seen + reading.shared > 0;
    issues.push = (issue) => {
      issues[issues.length] = issue;
      if (isAsked && issues.length <= MOST_SEEN) return issues.length;
      if (isAsked) cut(reading, [issue]);
      throw ENDED;
    };
    try {
      own.check(payload);
    } catch (error) {
      if (error !== ENDED) throw error;
    } finally {
      Reflect.deleteProperty(issues, 'push');
    }
  };
  const copy = new constr({ ...def, checks: [{ _zod: { ...own, check } }] }) as $ZodType;
  if (isReplaced(schema._zod, copy._zod, copy._zod)) return schema;
  return withRun(schema, (payload, ctx) => {
    reading = readingOf(ctx);
    return copy._zod.run(payload, ctx);
  });
}

/** The kinds of schemas that give a value or a plain object or list of its own, the same each time. */
const SURE_TO_MERGE = new Set(
  'any array bigint boolean date enum int literal never nonoptional null nullable number object optional readonly record string template_literal tuple undefined union unknown'.split(
    ' ',
  ),
);

/** What {@link isSureToMerge} found, by the internals of a schema: many parts can share one. */
const sureToMerge = new WeakMap<object, boolean>();

function isSureToMerge(schema: $ZodType): boolean {
  const known = sureToMerge.get(schema._zod);
  if (known !== undefined) return known;
  // Until it is known, for a part that leads back to the schema
  sureToMerge.set(schema._zod, false);
  const isSure = hasSureParts(schema);
  sureToMerge.set(schema._zod, isSure);
  return isSure;
}

function hasSureParts(schema: $ZodType): boolean {
  const def = schema._zod.def as Def;
  if (def.type === 'intersection') return !needsAllProblems(schema._zod);
  if (!SURE_TO_MERGE.has(def.type)) return false;
  // A side can take a key that the other one refuses
  if (def.type === 'record' && !isAnyKey(def['keyType'] as $ZodType)) return false;
  const fields = def.type === 'object' ? Object.values(def['shape'] as unknown as Shape) : [];
  const parts = [...ITEMS, ...PARTS, 'items'].flatMap((key) => def[key] ?? []);
  return [...parts, ...fields].every(isSureToMerge);
}

const isAnyKey = ({ _zod: { def } }: $ZodType) => def.type === 'string' && !def.checks?.length && !('format' in def);

/** By its names a class of Zod or of `zod/mini`, and not one that the host made with `z.core.$constructor()`. */
const isOfZod = (traits?: Set<string>) =>
  traits !== undefined && [...traits].every((name) => name in realZ || name.replace(/^ZodMini/, '$Zod') in realZ.core);

/** A check that Zod does not run after a wrong type. Not one with a condition of the host, or a class of the host. */
function isHarmless(check: $ZodCheck): boolean {
  const { constr, traits } = check._zod as unknown as { constr: new (def: object) => $ZodCheck; traits?: Set<string> };
  const def = check._zod.def as { check: string; when?: unknown };
  // What `check()` makes of a function has no class
  if (traits ? !isOfZod(traits) : !isSeen(check)) return false;
  if (def.check === 'custom') return !def.when;
  return !def.when || String(def.when) === String(new constr({ ...def, when: undefined })._zod.def.when);
}

/** Whether the function of a check gets the problems, as that of `superRefine()` and `check()`. Not that of `refine()`. */
const isSeen = ({ _zod: { def } }: $ZodCheck): boolean => def.check === 'custom' && !(def as { fn?: unknown }).fn;

/**
 * Whether the host put a function of its own in the place of Zod's `run` or `parse`, which a copy does not have, except
 * where the host also gave the schema a `constr` that passes it on. `empty` is a copy without parts.
 */
function isReplaced(original: Zod, copy: Zod, empty: Zod): boolean {
  const known = [String(empty.parse)];
  // Zod exchanges the function of a list, a record or an object in the first parse
  if (/^(array|object|record|tuple|map|set)$/.test(empty.def.type)) {
    empty.parse({ value: undefined, issues: [] }, {});
    known.push(String(empty.parse));
  }
  if (!known.includes(String(original.parse))) return true;
  // As a schema of Zod without checks
  const hasOneFunction = !original.def.checks?.length && original.run === original.parse;
  return hasOneFunction ? copy.run !== copy.parse : String(original.run) !== String(copy.run);
}

function emptied(parts: PropertyDescriptorMap): PropertyDescriptorMap {
  const emptyOf = (key: string, part: unknown) =>
    key === 'shape' ? {} : key === 'getter' ? () => realZ.any() : Array.isArray(part) ? [] : realZ.any();
  return Object.fromEntries(
    Object.entries(parts).map(([key, part]) => [key, { ...part, value: emptyOf(key, part.value) }]),
  );
}

/** What {@link isRecursive} found, by the internals of a schema: many parts can share one. The second is for `hops` 1. */
const recursive = [new WeakMap<object, boolean>(), new WeakMap<object, boolean>()];

/**
 * Whether a part of the schema leads back to it. Zod remembers what such a schema made of a value, for all places of the
 * schema: a copy beside it can't know it. As for Zod, a part that a function gives can be such a part: the field of a
 * getter, and what is behind more `z.lazy` than `hops` that were not read yet.
 */
function isRecursive({ _zod }: $ZodType, hops = 1): boolean {
  const known = recursive[hops].get(_zod);
  if (known !== undefined) return known;
  // Until it is known, for a part that leads back to the schema
  recursive[hops].set(_zod, true);
  const isIt = leadsBack(_zod, hops);
  recursive[hops].set(_zod, isIt);
  return isIt;
}

function leadsBack(zod: Zod, hops: number): boolean {
  const def = zod.def as Def;
  if (def.type === 'lazy') {
    const inner = def['_cachedInner'] ?? (hops > 0 ? (zod as unknown as { innerType: $ZodType }).innerType : undefined);
    return !inner || isRecursive(inner as $ZodType, 0);
  }
  const shape = def.type === 'object' ? declaredShapeOf(def as unknown as { shape: Shape }) : {};
  const values = [def, shape].map((parts) => Object.values(Object.getOwnPropertyDescriptors(parts ?? {})));
  if (!shape || values[1].some(({ get }) => get)) return true;
  return values.flat().some(({ value }) => [value].flat().some((part) => part?._zod?.def && isRecursive(part, hops)));
}

/** The fields as the host wrote them. None if Zod makes them of another object when they are first read. */
function declaredShapeOf(def: { shape: Shape }): Shape | undefined {
  const own = Object.getOwnPropertyDescriptor(def, 'shape');
  return own?.get ? (own.get as { raw?: Shape }).raw : def.shape;
}

/** The fields of an object. A getter that was not read yet stays one, as it can give a new object each time. */
function fieldsOf(def: { shape: Shape }, copyField: CopyPart, lateField: CopyPart): object {
  const declared = declaredShapeOf(def);
  const fields = Object.getOwnPropertyDescriptors(declared ?? def.shape) as Record<PropertyKey, PropertyDescriptor>;
  for (const name of Reflect.ownKeys(fields)) {
    const { value, enumerable } = fields[name];
    fields[name] =
      declared && value
        ? { value: copyField(value as $ZodType), enumerable }
        : { get: () => lateField(def.shape[name]), enumerable };
  }
  return Object.defineProperties({}, fields);
}

/** What a loop keeps of the problems so far. */
interface Kept {
  /** What they tell, see {@link toldBy}. */
  told: number;
  /** How many of them a function of the host can get. */
  seen: number;
}

/** The state of Zod's loop over the items or fields. That one never waits, so one runs at a time. */
interface Loop {
  kept: Kept;
  isOver: boolean;
  /** For an item whose result comes when the loop is over, see {@link lateItems}. */
  late?: (result: ParsePayload) => void;
  hasWrongKey: boolean;
  /** Whether the key of the next value is a wrong one whose problem is left out. */
  isSkipped: boolean;
}

const newLoop = (): Loop => ({
  kept: { told: 0, seen: 0 },
  isOver: false,
  late: undefined,
  hasWrongKey: false,
  isSkipped: false,
});

/** Calls `start` before each run of a schema, and what that gives after it. */
function around(zod: Zod, start: () => () => void): void {
  const { run } = zod;
  zod.run = (payload, ctx) => {
    const end = start();
    try {
      return run(payload, ctx);
    } finally {
      end();
    }
  };
}

/**
 * The checks of a copy: each calls `nameIt` with the problems so far before it runs. After an async one, Zod names the copy
 * in all new problems: `atLateName` is called if a function of the host that gets them can still wait then.
 */
function checksAfter(
  nameIt: (payload: ParsePayload) => void,
  checks: $ZodCheck[],
  atLateName: () => void,
): $ZodCheck[] {
  const waiting = new WeakSet<ParsePayload>();
  return checks.map((check) => {
    const { _zod: zod } = check;
    const value = (payload: ParsePayload) => {
      nameIt(payload);
      const result = zod.check(payload as never) as unknown;
      if (result instanceof Promise) {
        if (waiting.has(payload) && isSeen(check)) atLateName();
        waiting.add(payload);
      }
      return result;
    };
    return { _zod: Object.create(zod, { check: { value } }) };
  });
}

/**
 * Gives a parse with the copy up: its answer is dropped, and the schema itself decides, or the value is refused for its
 * levels. Nothing is thrown: Zod goes on to the end as usual. It calls no function after this problem, and each copy that ends later has one too. No other part is read.
 */
function giveUp(reading: Reading, payload: ParsePayload): ParsePayload {
  reading.isGivenUp = true;
  payload.issues.push({ code: 'custom', input: payload.value, path: [], continue: false });
  return payload;
}

/** Calls `read` with a result before Zod reads it. A promise is given on as it is: see {@link notedRun}. */
function readAfter<R extends ReturnType<Run>>(result: R, read: (result: ParsePayload) => void): R {
  if (result instanceof Promise) void result.then(read, () => undefined);
  else read(result);
  return result;
}

/** A part whose runs are noted in the {@link Reading}, for the values of `isSo`. */
function noted(as: Noted, part: $ZodType, isSo?: (value: unknown) => boolean): $ZodType {
  return withRun(
    part,
    notedRun(as, (payload, ctx) => part._zod.run(payload, ctx), isSo),
  );
}

function notedRun(as: Noted, run: Run, isSo = (_value: unknown) => true): Run {
  return (payload, ctx) => {
    const reading = readingOf(ctx);
    if (reading.isGivenUp) return giveUp(reading, payload);
    if (!isSo(payload.value)) return run(payload, ctx);
    const end = () => void reading[as]--;
    reading[as]++;
    if (as === 'seen' || as === 'piped') reading.isAsked = true;
    const result = run(payload, ctx);
    // The promise is given on as it is: one step more can change the order of the keys of an object
    if (result instanceof Promise) void result.then(end, end);
    else end();
    return result;
  };
}

/**
 * The schema of the items. After the first wrong one of a loop, it leaves the others unread. Inside of a schema that
 * takes another value for a wrong one, it reads them all, as Zod does, and leaves out problems that tell nothing new.
 */
function itemOf(loop: Loop, item: $ZodType): $ZodType {
  return withRun(item, (payload, ctx) => {
    const reading = readingOf(ctx);
    if (reading.isGivenUp && !loop.isOver) {
      // Zod can drop the problem that a missing field had
      loop.isOver = true;
      return giveUp(reading, payload);
    }
    if (loop.isOver || loop.isSkipped) {
      loop.isSkipped = false;
      return payload;
    }
    const result = item._zod.run(payload, ctx);
    if (result instanceof Promise) {
      loop.late ??= lateItems(reading, loop.kept);
      return readAfter(result, loop.late);
    }
    if (result.issues.length === 0 || isForHost(reading, loop.kept, result.issues)) return result;
    if (isFull(reading)) leaveFirst(result.issues);
    else if (reading.dropping > 0) return isNews(loop.kept, result.issues) ? result : { ...result, issues: [] };
    loop.isOver = true;
    // What is around has this problem then, so it is dropped with it
    if (reading.dropping === 0) reading.ended++;
    // No check then runs on the value, as it would see unread items
    endAt(result.issues);
    return result;
  });
}

/**
 * Leaves out the problems that tell nothing new, for the items of one loop that wait for a promise, such as those with an
 * async check. It is called before Zod reads a result. All items are checked, as Zod starts them all.
 */
function lateItems(reading: Reading, kept: Kept): (result: ParsePayload) => void {
  return (result) => {
    const { issues } = result;
    if (issues.length === 0 || isForHost(reading, kept, issues)) return;
    if (isFull(reading)) leaveFirst(issues);
    if (!isNews(kept, issues)) result.issues = [];
  };
}

/**
 * Whether a function of the host can get these problems, or a pipe can lose them, so that they stay. Zod calls a function
 * only where each problem lets it go on, such as that of a short text, and not after a wrong type.
 */
function isForHost(reading: Reading, kept: Kept, issues: Issues): boolean {
  const { seen, piped, handedOn, shared } = reading;
  if (shared > 0) for (const { path } of issues) reading.weight += WEIGHT_OF_PROBLEM + (path?.length ?? 0);
  const isOfKeys = piped + handedOn > 0 && issues.every(({ code }) => code === 'unrecognized_keys');
  if (isOfKeys && handedOn > 0) {
    if (!isFull(reading)) return true;
    // A function behind the pipe can take them away
    reading.isAsked = true;
  }
  if (!isOfKeys && (seen + shared === 0 || issues.some((issue) => issue.continue !== true))) return false;
  kept.seen += issues.length;
  if (kept.seen <= MOST_SEEN && !isFull(reading)) return true;
  cut(reading, issues);
  return false;
}

const isFull = ({ weight }: Reading) => weight > MOST_WEIGHT;

/** Leaves the first problem, and of the others only what tells something new. */
function leaveFirst(issues: Issues): void {
  const { kept } = newLoop();
  issues.splice(0, issues.length, ...issues.filter((issue) => isNews(kept, [issue])));
}

/** Leaves out the problems for a function of the host that come next: Zod runs no check after one of `issues`. */
function cut(reading: Reading, issues: Issues): void {
  reading.isCut = true;
  endAt(issues);
}

function endAt(issues: Issues): void {
  for (const issue of issues) Object.assign(issue, { continue: false });
}

/** The schema of a field, as {@link itemOf}. All missing ones are read, and Zod can drop the problems of an optional one. */
function fieldOf(loop: Loop, field: $ZodType): $ZodType {
  const item = itemOf(loop, field);
  return withRun(field, (payload, ctx) => {
    if (payload.value !== undefined) return item._zod.run(payload, ctx);
    if (readingOf(ctx).isGivenUp) return giveUp(readingOf(ctx), payload);
    const [reading, { kept }] = [readingOf(ctx), loop];
    const { optin, optout } = field._zod;
    return readAfter(field._zod.run(payload, ctx), (result) => {
      const { issues } = result;
      if (issues.length === 0 || (optin && optout === 'optional') || isForHost(reading, kept, issues)) return;
      if (isFull(reading) && !isNews(kept, issues)) result.issues = [];
    });
  });
}

/** A side of an intersection: a function of the host around it gets the problems of both. */
function sideOf(loop: Loop, side: $ZodType): $ZodType {
  return withRun(side, (payload, ctx) => {
    const { kept } = loop;
    return readAfter(side._zod.run(payload, ctx), ({ issues }) => {
      if (issues.length > 0) isForHost(readingOf(ctx), kept, issues);
    });
  });
}

/** The schema of the keys of a record, as {@link itemOf}: after a wrong key, the others are not read or not named. */
function keyOf(loop: Loop, key: $ZodType): $ZodType {
  return withRun(key, (payload, ctx) => {
    const reading = readingOf(ctx);
    if (loop.isOver || reading.isGivenUp) return payload;
    const { value } = payload;
    const result = key._zod.run(payload, ctx);
    if (result instanceof Promise || result.issues.length === 0) return result;
    // Zod tries it as a number next
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) return result;
    if (reading.dropping === 0) {
      loop.isOver = true;
      reading.ended++;
      return result;
    }
    if (loop.hasWrongKey) {
      loop.isSkipped = true;
      return { ...result, issues: [] };
    }
    loop.hasWrongKey = true;
    return result;
  });
}

/**
 * All that Zod asks about the problems of a part: whether there are any, whether one stops the checks, and whether one
 * is more than an unknown key. As bits.
 */
function toldBy(issues: Issues): number {
  let told = 1;
  for (const { continue: goesOn, code } of issues as (Issues[number] & Pick<$ZodIssue, 'code'>)[]) {
    told |= (goesOn !== true ? 2 : 0) | (code !== 'unrecognized_keys' ? 4 : 0);
  }
  return told;
}

/** Whether problems tell more than those before them, which are in `so`. */
function isNews(so: Kept, issues: Issues): boolean {
  const before = so.told;
  so.told |= toldBy(issues);
  return so.told !== before;
}

/** What a pipe hands its value to, such as a transform. Zod can do so despite a problem, but not with unread items. */
function nextOf(next: $ZodType): $ZodType {
  return withRun(next, (payload, ctx) => {
    if (readingOf(ctx).isGivenUp) return giveUp(readingOf(ctx), payload);
    return payload.issues.some((issue) => issue.continue === false) ? payload : next._zod.run(payload, ctx);
  });
}

function withRun(schema: $ZodType, run: Run): $ZodType {
  return Object.create(schema, { _zod: { value: Object.create(schema._zod, { run: { value: run } }) } }) as $ZodType;
}
