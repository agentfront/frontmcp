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
  /** The parts being run whose problems the schema around them can drop, to take another value. */
  dropping: number;
  /** Those of them in a `.catch()` with a function, which gets all problems, not only those that let a check go on. */
  caught: number;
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
  /** How many the stack has room for: up to {@link MOST_DEPTH}. */
  mostDepth: number;
  /** What the problems count that Zod keeps now, see {@link MOST_WEIGHT}. */
  weight: number;
  /** What a result counts, until the part around it takes that over. */
  passedOn: WeakMap<ParsePayload, number>;
  /** Whether the value has too many levels, and is refused. No other part of it is read then. */
  isTooDeep: boolean;
}

export const newReading = (): Reading => ({
  dropping: 0,
  caught: 0,
  seen: 0,
  piped: 0,
  handedOn: 0,
  shared: 0,
  isAsked: false,
  isCut: false,
  depth: 0,
  mostDepth: depthWithRoom(),
  isTooDeep: false,
  weight: 0,
  passedOn: new WeakMap(),
});

type CopyPart = (part: $ZodType) => $ZodType;
type Noted = 'dropping' | 'caught' | 'seen' | 'piped' | 'handedOn' | 'shared';

/** A function of the host is not called with more problems than this, but that of a `.catch()` is, with the first ones. */
const MOST_SEEN = 4_000;

/** What the problems can count that are kept at the same time. */
const MOST_WEIGHT = 4_000_000;
/** What a problem without a path counts. */
const WEIGHT_OF_PROBLEM = 20;

/** So many copies run inside of each other at most: 250 levels of an object in an optional field, or 166 of any JSON. */
const MOST_DEPTH = 500;
/** So many calls with so many arguments take more of the stack than these copies. */
const CALLS_OF_ROOM = 40;
const ARGUMENTS_OF_CALL = 2_000;
/** So many of these calls stay free for a function that an engine compiles at its first call, and for making a copy. */
const CALLS_LEFT_FREE = 4;

/** Where the context of such a parse holds its {@link Reading}. */
export const READING = Symbol('reading');

const readingOf = (ctx: object) => (ctx as { [READING]: Reading })[READING];

/** Where a schema holds the one of its items, as many as the value has, and where those of its other parts. */
const ITEMS = ['element', 'valueType', 'rest', 'catchall'];
const PARTS = ['innerType', 'left', 'right', 'options'];
/** The kinds of schemas whose result Zod remembers to the end of the parse, with its problems, if they are recursive. */
const REMEMBERED = ['array', 'object', 'tuple', 'record', 'map', 'set'];

/** The kinds of schemas that can drop the problems of a part, and the values they do it for. */
const IS_DROPPING: Record<string, ((value: unknown) => boolean) | undefined> = {
  union: () => true,
  catch: () => true,
  // It does so for the value that its part takes for a missing one
  optional: (value) => value === undefined,
};

/** By the internals of the original, which a stand-in of lazyZ shares with the schema it stands for. Null: no copy. */
const copies = new WeakMap<object, $ZodType | null>();

let unfinished: object[] = [];

/** Thrown for a schema that has no copy, but never in a parse: see {@link lateCopyOf}. */
const NO_COPY = new Error('the schema has no copy');
const NO_ROOM = new Error('no room on the call stack');
/** Thrown where a getter of the host throws: it can give the field in a later parse. */
const NOT_READY = new Error('a field of the schema is not ready');

/**
 * A copy of a schema that gives the same data, and names only the first wrong item of a list or a record, and the first
 * wrong field of an object, or more where a function of the host can get them, see {@link isForHost}. The schema itself
 * stays as it is: its owner can use it at the same time. A part of it that needs all problems is not copied, see
 * {@link needsAllProblems}. None for a schema that Zod cannot build again, for a compiled one, for one with a part of a
 * Zod before 4.5 or with a replaced function.
 */
export function namingFirstProblems<S extends $ZodType>(schema: S, reading: Reading): S | undefined {
  const copy = madeCopyOf(schema);
  if (copy === NO_ROOM) reading.isTooDeep = true;
  return copy instanceof Error ? undefined : (copy as S);
}

function freeCalls(most: number): number {
  let started = 0;
  const call = (): void => {
    if (started++ < most) Reflect.apply(call, undefined, Array(ARGUMENTS_OF_CALL));
  };
  try {
    call();
    return most;
  } catch {
    return started - 1;
  }
}

function depthWithRoom(): number {
  const free = freeCalls(CALLS_OF_ROOM + CALLS_LEFT_FREE) - CALLS_LEFT_FREE;
  return Math.floor((MOST_DEPTH * Math.max(free, 0)) / CALLS_OF_ROOM);
}

/** An answer that names one problem of the whole value. */
export const refusalOf = (message: string): realZ.ZodSafeParseError<never> =>
  realZ.custom<never>(() => false, message).safeParse(undefined) as realZ.ZodSafeParseError<never>;

const isStackError = (error: unknown) =>
  error instanceof Error && /call stack|stack overflow|too much recursion/i.test(error.message);

/** The copy of a part that a parse first comes to. One without a copy is read as it is. Zod keeps what this gives. */
function lateCopyOf(schema: $ZodType): $ZodType {
  const copy = madeCopyOf(schema);
  if (copy === NO_COPY) return schema;
  if (!(copy instanceof Error)) return copy;
  // The next parse can have more room, or a field that was not ready
  return withRun(schema, (payload, ctx) => {
    const reading = readingOf(ctx);
    const later = namingFirstProblems(schema, reading) ?? schema;
    return reading.isTooDeep ? refuse(payload) : later._zod.run(payload, ctx);
  });
}

/**
 * The copy of a schema, or why there is none. Without room, or if a field is not ready, nothing is remembered of the copies
 * that were not finished.
 */
function madeCopyOf(schema: $ZodType): $ZodType | Error {
  const outer = unfinished;
  unfinished = [];
  try {
    return copyOf(schema);
  } catch (error) {
    const hasNoRoom = error === NO_ROOM || isStackError(error);
    for (const zod of unfinished) {
      if (hasNoRoom || error === NOT_READY) copies.delete(zod);
      else copies.set(zod, null);
    }
    if (hasNoRoom) return NO_ROOM;
    return error === NOT_READY ? NOT_READY : NO_COPY;
  } finally {
    unfinished = outer;
  }
}

function copyOf(schema: $ZodType): $ZodType {
  const { _zod: zod } = schema;
  const known = copies.get(zod);
  if (known) return known;
  if (known === null) throw NO_COPY;
  if (freeCalls(CALLS_LEFT_FREE) < CALLS_LEFT_FREE) throw NO_ROOM;
  // For a part that leads back to this schema before its copy is there
  copies.set(
    zod,
    realZ.lazy(() => lateCopyOf(schema) as realZ.ZodType),
  );
  unfinished.push(zod);
  const copy = newCopyOf(schema);
  copies.set(zod, copy);
  unfinished.pop();
  return copy;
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
    if (item) keep(key, def.type === 'set' ? guarded(loop, copyOf(item)) : itemOf(loop, copyOf(item)));
  }
  const isDropping = IS_DROPPING[def.type];
  const isOfSides = def.type === 'intersection';
  const copyPart = (part: $ZodType) => {
    if (def.type === 'catch') return caughtOf(loop, def, copyOf(part));
    if (isDropping) return noted(loop, 'dropping', copyOf(part), isDropping);
    return isOfSides ? sideOf(loop, copyOf(part)) : copyOf(part);
  };
  for (const key of PARTS) {
    const part = def[key];
    if (part) keep(key, Array.isArray(part) ? part.map(copyPart) : copyPart(part));
  }
  const copyField = (field: $ZodType) => fieldOf(loop, copyOf(field));
  // Zod names a field that is no schema, but only where a value comes to it
  const lateField = (field?: $ZodType) => (field?._zod ? fieldOf(loop, lateCopyOf(field)) : field);
  if (def['items']) keep('items', (def['items'] as $ZodType[]).map(copyField));
  if (def.type === 'object') keep('shape', fieldsOf(def as unknown as { shape: Shape }, copyField, lateField));
  if (def['out']) keep('out', nextOf(copyOf(def['out'] as $ZodType)));
  if (def.type === 'lazy') keep('getter', () => lateCopyOf((original as unknown as { innerType: $ZodType }).innerType));
  if (def['keyType']) {
    const key = copyOf(def['keyType'] as $ZodType);
    // A loose record takes a wrong key, and one with a list of its keys names all others in one problem
    const isNamed = def.type === 'record' && (def['mode'] as unknown) !== 'loose' && !key._zod.values;
    keep('keyType', isNamed ? keyOf(loop, key) : guarded(loop, key));
  }
  if (Object.keys(parts).length === 0) return isOfJsonSchema(original) ? endingEarly(schema) : schema;
  if (needsAllProblems(original)) {
    if (isRecursive(schema)) throw NO_COPY;
    return schema;
  }

  const from = def['in'] as $ZodType | undefined;
  if (from && from._zod.def.type !== 'transform') {
    const isLast = (def['out'] as $ZodType)._zod.def.type === 'transform';
    keep('in', noted(loop, isLast ? 'piped' : 'handedOn', copyOf(from)));
  } else if (from) keep('in', guarded(loop, copyOf(from)));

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
  const watched = (issue: object) => {
    let { schema } = issue as { schema?: unknown };
    if (schema !== undefined) return issue;
    const set = (value: unknown) => void (schema = value === copy ? named : value);
    return Object.defineProperty(issue, 'schema', { get: () => schema, set, enumerable: true, configurable: true });
  };
  const watchedList = (issues: ParsePayload['issues']) => {
    issues.forEach(watched);
    const value = (...added: object[]) => Array.prototype.push.apply(issues, added.map(watched));
    return Object.defineProperty(issues, 'push', { value, configurable: true, writable: true });
  };
  const nameLate = (payload: ParsePayload) => {
    let issues = watchedList(payload.issues);
    const set = (list: ParsePayload['issues']) => void (issues = watchedList(list));
    Object.defineProperty(payload, 'issues', { get: () => issues, set, enumerable: true, configurable: true });
  };
  const seen = def.checks?.some(isSeen) && checksAfter(nameIt, nameLate, def.checks);
  if (seen) keep('checks', seen);
  const copy = build(parts);
  if (isReplaced(original, copy._zod, build(emptied(parts))._zod)) throw NO_COPY;
  let { parse } = copy._zod;
  const { run } = copy._zod;
  const hasChecks = run !== parse;
  const isShared = isRecursive(schema);
  const isRemembered = isShared && REMEMBERED.includes(def.type);
  const settle = (reading: Reading, kept: Kept) => !isRemembered && giveBack(reading, kept);
  const parseOnce: Run = (payload, ctx) => {
    const { kept } = loop;
    let isLate = false;
    const read = readAfter(parse(payload, ctx), (result) => {
      const reading = readingOf(ctx);
      kept.result = result;
      settle(reading, kept);
      // The checks come next, and one of them can take the problems away
      if (isLate && hasChecks) void Promise.resolve().then(() => settle(reading, kept));
      // They would run on the value that it takes in the place of one that was not read to the end
      if (isDropping && hasChecks && reading.isTooDeep) refuse(result);
    });
    isLate = true;
    return read;
  };
  // Zod sets another one in the first parse
  Object.defineProperty(copy._zod, 'parse', { get: () => parseOnce, set: (next: Run) => void (parse = next) });
  const finish = (reading: Reading, kept: Kept, result: ParsePayload) => {
    if (result.issues.length > 0) nameIt(result);
    kept.result = result;
    if (!settle(reading, kept) && !isRemembered) passOn(reading, kept, result);
    if (reading.isTooDeep) refuse(result);
  };
  copy._zod.run = (payload, ctx) => {
    const reading = readingOf(ctx);
    // A missing value has no levels
    if (reading.depth >= reading.mostDepth && payload.value !== undefined) reading.isTooDeep = true;
    if (reading.isTooDeep) return refuse(payload);
    // An item can start another loop of the same schema
    const outer = { ...loop };
    const { kept } = Object.assign(loop, newLoop());
    kept.before = payload.issues.length;
    reading.depth++;
    try {
      const result = (hasChecks ? run : parseOnce)(payload, ctx);
      // A function can have taken the problems away before one that still waits
      settle(reading, kept);
      return readAfter(result, (done) => finish(reading, kept, done));
    } finally {
      reading.depth--;
      Object.assign(loop, outer);
    }
  };
  if (seen) copy._zod.run = notedRun('seen', copy._zod.run);
  if (isShared) copy._zod.run = notedRun('shared', copy._zod.run);
  return copy;
}

function isOlder({ version: { major, minor } }: Zod): boolean {
  return major < 4 || (major === 4 && minor < 5);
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
function needsAllProblems({ def, traits }: Zod, parts?: Set<object>): boolean {
  const { type, left, right, checks = [] } = def as Def;
  if (!isOfZod(traits) || !checks.every(isHarmless)) return true;
  return type === 'intersection' && ![left, right].every((side) => isSureToMerge(side as $ZodType, parts));
}

/** The functions of `z.fromJSONSchema()` that name every repeated item of a list, and every wrong name of an object. */
let ofJsonSchema: (string | undefined)[] | undefined;

function isOfJsonSchema({ def }: Zod): boolean {
  const { type, checks = [] } = def as Def;
  if (type !== 'transform' || checks.length !== 1) return false;
  ofJsonSchema ??= ([{ uniqueItems: true }, { propertyNames: {} }] as const).map((schema, index) => {
    const made = realZ.fromJSONSchema({ type: index === 0 ? 'array' : 'object', ...schema })._zod.def as Def;
    return sourceOf((made['in'] as $ZodType | undefined)?._zod.def.checks?.[0]);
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
    const isForCheck = reading.seen + reading.shared > 0;
    const isAsked = isForCheck || reading.caught > 0;
    const room = (MOST_WEIGHT - reading.weight) / WEIGHT_OF_PROBLEM;
    const most = isForCheck && reading.dropping > 0 ? room : MOST_SEEN;
    issues.push = (issue) => {
      issues[issues.length] = issue;
      if (isAsked && issues.length <= most) return issues.length;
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
    if (reading.shared === 0) weigh(reading, payload);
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

/** So many parts of a schema are looked at. A part that leads on can give a new schema each time. */
const MOST_PARTS = 2_000;

/** Whether a schema and all its parts are of these kinds. `parts` are the ones looked at so far. */
function isSureToMerge(schema: $ZodType, parts = new Set<object>()): boolean {
  if (parts.has(schema._zod)) return true;
  parts.add(schema._zod);
  return parts.size <= MOST_PARTS && hasSureParts(schema, parts);
}

function hasSureParts(schema: $ZodType, seen: Set<object>): boolean {
  const def = schema._zod.def as Def;
  if (def.type === 'intersection') return !needsAllProblems(schema._zod, seen);
  if (def.type === 'lazy') return isSureToMerge((schema._zod as unknown as { innerType: $ZodType }).innerType, seen);
  if (!SURE_TO_MERGE.has(def.type)) return false;
  // A side can take a key that the other one refuses
  if (def.type === 'record' && !isAnyKey(def['keyType'] as $ZodType)) return false;
  const fields = def.type === 'object' ? Object.values(readShapeOf(def as unknown as { shape: Shape })) : [];
  const parts = [...ITEMS, ...PARTS, 'items'].flatMap((key) => def[key] ?? []);
  return [...parts, ...fields].every((part) => isSureToMerge(part, seen));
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
  try {
    const isIt = leadsBack(_zod, hops);
    recursive[hops].set(_zod, isIt);
    return isIt;
  } catch (error) {
    recursive[hops].delete(_zod);
    throw error;
  }
}

function leadsBack(zod: Zod, hops: number): boolean {
  const def = zod.def as Def;
  if (def.type === 'lazy') {
    const inner = def['_cachedInner'] ?? (hops > 0 ? (zod as unknown as { innerType: $ZodType }).innerType : undefined);
    return !inner || isRecursive(inner as $ZodType, 0);
  }
  const shape = def.type === 'object' ? shapeToFollow(zod) : {};
  const values = [def, shape].map((parts) => Object.values(Object.getOwnPropertyDescriptors(parts ?? {})));
  if (!shape || values[1].some(({ get }) => get)) return true;
  return values.flat().some(({ value }) => [value].flat().some((part) => part?._zod?.def && isRecursive(part, hops)));
}

/** The fields that lead on. Zod 4.5 does not tell what the host wrote: it reads all of them itself before the first parse. */
function shapeToFollow({ def, version }: Zod): Shape | undefined {
  const own = def as unknown as { shape: Shape };
  return declaredShapeOf(own) ?? (version.minor < 6 ? readShapeOf(own) : undefined);
}

/** The fields as the host wrote them. None if Zod makes them of another object when they are first read. */
function declaredShapeOf(def: { shape: Shape }): Shape | undefined {
  const own = Object.getOwnPropertyDescriptor(def, 'shape');
  return own?.get ? (own.get as { raw?: Shape }).raw : def.shape;
}

function readShapeOf(def: { shape: Shape }): Shape {
  try {
    return def.shape;
  } catch (error) {
    throw isStackError(error) ? error : NOT_READY;
  }
}

/** The fields of an object. A getter that was not read yet stays one, as it can give a new object each time. */
function fieldsOf(
  def: { shape: Shape },
  copyField: CopyPart,
  lateField: (part?: $ZodType) => $ZodType | undefined,
): object {
  const declared = declaredShapeOf(def);
  const fields = Object.getOwnPropertyDescriptors(declared ?? readShapeOf(def)) as Record<
    PropertyKey,
    PropertyDescriptor
  >;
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
  /** What the problems count that the part can still drop. */
  weight: number;
  /** How many problems there were before the part. */
  before: number;
  /** What the part gave, once it has: an option of a union can end after it. */
  result?: ParsePayload;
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
  kept: { told: 0, seen: 0, weight: 0, before: 0 },
  isOver: false,
  late: undefined,
  hasWrongKey: false,
  isSkipped: false,
});

/** After an async check, Zod names the copy in new problems: `nameLate` is for a function of the host that still waits then. */
function checksAfter(
  nameIt: (payload: ParsePayload) => void,
  nameLate: (payload: ParsePayload) => void,
  checks: $ZodCheck[],
): $ZodCheck[] {
  const waiting = new WeakSet<ParsePayload>();
  return checks.map((check) => {
    const { _zod: zod } = check;
    const value = (payload: ParsePayload) => {
      nameIt(payload);
      const result = zod.check(payload as never) as unknown;
      if (result instanceof Promise) {
        if (waiting.has(payload) && isSeen(check)) nameLate(payload);
        waiting.add(payload);
      }
      return result;
    };
    return { _zod: Object.create(zod, { check: { value } }) };
  });
}

/**
 * What a part has that comes after too many levels: a problem, and it is not read. Nothing is thrown: Zod goes on to the end
 * as usual. It calls no function after this problem, and each copy that ends later has one too.
 */
function refuse(payload: ParsePayload): ParsePayload {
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
function noted(loop: Loop, as: Noted, part: $ZodType, isSo = (_value: unknown) => true): $ZodType {
  const run = notedRun(as, takenOver(loop, part));
  return withRun(part, (payload, ctx) => (isSo(payload.value) ? run(payload, ctx) : part._zod.run(payload, ctx)));
}

/** The part of a `.catch()`, which gives another value if the part has a problem. */
function caughtOf(loop: Loop, { catchValue }: Def, part: $ZodType): $ZodType {
  const isConstant = '~constantCatch' in (catchValue as object);
  const run = notedRun('dropping', takenOver(loop, part));
  const caught = isConstant ? run : notedRun('caught', run);
  return withRun(part, (payload, ctx) =>
    readAfter(caught(payload, ctx), (result) => {
      // Its function is not called after too many levels. The copy of the catch has that problem again
      if (readingOf(ctx).isTooDeep) result.issues = [];
      else if (!isConstant) nameFirst(result.issues);
    }),
  );
}

function notedRun(as: Noted, run: Run): Run {
  return (payload, ctx) => {
    const reading = readingOf(ctx);
    if (reading.isTooDeep) return refuse(payload);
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

/** A part that is not read after too many levels. */
function guarded(loop: Loop, part: $ZodType): $ZodType {
  const run = takenOver(loop, part);
  return withRun(part, (payload, ctx) => (readingOf(ctx).isTooDeep ? refuse(payload) : run(payload, ctx)));
}

/**
 * The schema of the items. After the first wrong one of a loop, it leaves the others unread. Inside of a schema that
 * takes another value for a wrong one, it reads them all, as Zod does, and leaves out problems that tell nothing new.
 */
function itemOf(loop: Loop, item: $ZodType): $ZodType {
  return withRun(item, (payload, ctx) => {
    const reading = readingOf(ctx);
    if (reading.isTooDeep && !loop.isOver) {
      // Zod can drop the problem that a missing field had
      loop.isOver = true;
      return refuse(payload);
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
    if (result.issues.length === 0) return result;
    if (!isForHost(reading, loop.kept, result)) {
      if (isFull(reading)) leaveFirst(result.issues);
      if (isFull(reading) || reading.dropping === 0) {
        // What is around has this problem then, or is dropped with it
        loop.isOver = true;
        // No check then runs on the value, as it would see unread items
        endAt(result.issues);
      } else if (!isNews(loop.kept, result.issues)) result.issues = [];
    }
    takeOver(reading, loop.kept, result);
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
    if (issues.length > 0 && !isForHost(reading, kept, result)) {
      if (isFull(reading)) leaveFirst(issues);
      if (!isNews(kept, issues)) result.issues = [];
    }
    takeOver(reading, kept, result);
  };
}

/**
 * Whether a function of the host can get these problems, or a pipe can lose them, so that they stay. Zod calls a function
 * only where each problem lets it go on, such as that of a short text, and not after a wrong type. That of a `.catch()`
 * gets every problem.
 */
function isForHost(reading: Reading, kept: Kept, result: ParsePayload): boolean {
  const { issues } = result;
  const { caught, dropping, seen, piped, handedOn, shared } = reading;
  if (shared > 0) for (const { path } of issues) count(reading, kept, WEIGHT_OF_PROBLEM + (path?.length ?? 0));
  const isOfKeys = piped + handedOn > 0 && issues.every(({ code }) => code === 'unrecognized_keys');
  if (isOfKeys && handedOn > 0) {
    if (!isFull(reading)) return true;
    // A function behind the pipe can take them away
    reading.isAsked = true;
  }
  const isForCheck = isOfKeys || (seen + shared > 0 && issues.every((issue) => issue.continue === true));
  if (!isForCheck && caught === 0) return false;
  kept.seen += issues.length;
  const isWithin = kept.seen <= MOST_SEEN || (isForCheck && dropping > 0);
  if (isWithin && shared === 0) weigh(reading, result);
  if (isWithin && !isFull(reading)) return true;
  // The function of a catch would get fewer than the first ones
  const isMissed = caught > 0 && isWithin && shared === 0;
  if (isMissed) reading.isAsked = true;
  if (isForCheck || isMissed) cut(reading, issues);
  return false;
}

function count(reading: Reading, kept: Kept, weight: number): void {
  reading.weight += weight;
  kept.weight += weight;
}

/** A result counts what its parts do, and each of its problems at least once. */
function weigh(reading: Reading, result: ParsePayload): void {
  const counted = reading.passedOn.get(result) ?? 0;
  const weight = Math.max(counted, WEIGHT_OF_PROBLEM * result.issues.length);
  reading.weight += weight - counted;
  reading.passedOn.set(result, weight);
}

/** What a result counts goes to the part around it, or back if that has ended or its problems were left out. */
function takeOver(reading: Reading, kept: Kept, result: ParsePayload): void {
  const weight = reading.passedOn.get(result) ?? 0;
  reading.passedOn.delete(result);
  if (kept.result || result.issues.length === 0) reading.weight -= weight;
  else kept.weight += weight;
}

/** Whether the result of a part has no problem: Zod has then let go of all that the part had. */
function giveBack(reading: Reading, kept: Kept): boolean {
  const { result, before, weight } = kept;
  if (!result || result.issues.length > before) return false;
  reading.weight -= weight + (reading.passedOn.get(result) ?? 0);
  reading.passedOn.delete(result);
  kept.weight = 0;
  return true;
}

function passOn(reading: Reading, kept: Kept, result: ParsePayload): void {
  reading.passedOn.set(result, kept.weight + (reading.passedOn.get(result) ?? 0));
  kept.weight = 0;
}

/** The run of a part whose problems count for the part around it. */
function takenOver(loop: Loop, part: $ZodType): Run {
  return (payload, ctx) => {
    const { kept } = loop;
    return readAfter(part._zod.run(payload, ctx), (result) => takeOver(readingOf(ctx), kept, result));
  };
}

const isFull = ({ weight }: Reading) => weight > MOST_WEIGHT;

/** Leaves the first problems, as many as an answer names, also of the options of a union. */
export function nameFirst(issues: object[]): void {
  issues.splice(MOST_SEEN);
  for (const { code, errors } of issues as { code?: string; errors?: object[][] }[]) {
    if (code === 'invalid_union') errors?.forEach(nameFirst);
  }
}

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
  const missing = notedRun('dropping', takenOver(loop, field));
  return withRun(field, (payload, ctx) => {
    if (payload.value !== undefined) return item._zod.run(payload, ctx);
    const [reading, { kept }] = [readingOf(ctx), loop];
    if (reading.isTooDeep) return refuse(payload);
    const { optin, optout } = field._zod;
    if (optin && optout === 'optional') return missing(payload, ctx);
    return readAfter(field._zod.run(payload, ctx), (result) => {
      const { issues } = result;
      const isLeft = issues.length > 0 && !isForHost(reading, kept, result) && isFull(reading);
      if (isLeft && !isNews(kept, issues)) result.issues = [];
      takeOver(reading, kept, result);
    });
  });
}

/** A side of an intersection: a function of the host around it gets the problems of both. */
function sideOf(loop: Loop, side: $ZodType): $ZodType {
  return withRun(side, (payload, ctx) => {
    const { kept } = loop;
    if (readingOf(ctx).isTooDeep) return refuse(payload);
    return readAfter(side._zod.run(payload, ctx), (result) => {
      if (result.issues.length > 0) isForHost(readingOf(ctx), kept, result);
      takeOver(readingOf(ctx), kept, result);
    });
  });
}

/** The schema of the keys of a record, as {@link itemOf}: after a wrong key, the others are not read or not named. */
function keyOf(loop: Loop, key: $ZodType): $ZodType {
  return withRun(key, (payload, ctx) => {
    const reading = readingOf(ctx);
    if (loop.isOver || reading.isTooDeep) return payload;
    const { value } = payload;
    const result = key._zod.run(payload, ctx);
    if (result instanceof Promise || result.issues.length === 0) return result;
    const isKept = reading.caught > 0 && isForHost(reading, loop.kept, result);
    takeOver(reading, loop.kept, result);
    if (isKept) return result;
    // Zod tries it as a number next
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) return result;
    if (reading.dropping === 0) {
      loop.isOver = true;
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
    if (readingOf(ctx).isTooDeep) return refuse(payload);
    return payload.issues.some((issue) => issue.continue === false) ? payload : next._zod.run(payload, ctx);
  });
}

function withRun(schema: $ZodType, run: Run): $ZodType {
  return Object.create(schema, { _zod: { value: Object.create(schema._zod, { run: { value: run } }) } }) as $ZodType;
}
