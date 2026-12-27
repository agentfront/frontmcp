import { z as realZ } from 'zod';
import type { $ZodCheck, $ZodIssue, $ZodType, $ZodTypeDef, ParsePayload } from 'zod/v4/core';

type Zod = $ZodType['_zod'];
type Run = Zod['run'];
type Shape = Record<PropertyKey, $ZodType>;
type Def = $ZodTypeDef & Record<string, $ZodType | $ZodType[] | undefined>;

/** What one parse with a copy notes. */
export interface Reading {
  /** The loops over items or fields that ended at a wrong one. After one, "no problem" is no answer. */
  ended: number;
  /** The unions and `catch`es being run: they take another value for a wrong one, whatever is wrong with it. */
  replacing: number;
}

/** Where the context of such a parse holds its {@link Reading}. */
export const READING = Symbol('reading');

const readingOf = (ctx: object) => (ctx as { [READING]: Reading })[READING];

/** Where a schema holds the one of its items, as many as the value has, and where those of its other parts. */
const ITEMS = ['element', 'valueType', 'rest', 'catchall'];
const PARTS = ['innerType', 'left', 'right', 'in', 'options'];

/** By the internals of the original, which a stand-in of lazyZ shares with the schema it stands for. Null: no copy. */
const copies = new WeakMap<object, $ZodType | null>();

/** Thrown for a schema that has no copy, also when a parse with the copy of another one first comes to it. */
const NO_COPY = new Error('the schema has no copy');

/**
 * A copy of a schema that gives the same data, and names only the first wrong item of a list or a record, and the first
 * wrong field of an object. The schema itself stays as it is: its owner can use it at the same time. A part whose
 * problems a function of the host can see is not copied, see {@link needsAllProblems}. None for a schema that Zod cannot
 * build again, for a compiled one, for one with a part of a Zod before 4.6.1 or with a replaced function.
 */
export function namingFirstProblems<S extends $ZodType>(schema: S): S | undefined {
  try {
    return copyOf(schema) as S;
  } catch {
    return undefined;
  }
}

/** Takes note of what a parse with a copy threw: it can have come to a part that has none. */
export function copyThrew(schema: $ZodType, error: unknown): void {
  if (error === NO_COPY) copies.set(schema._zod, null);
}

function copyOf(schema: $ZodType): $ZodType {
  const known = copies.get(schema._zod);
  if (known) return known;
  if (known === null) throw NO_COPY;
  // For a part that leads back to this schema before its copy is there
  const later = realZ.lazy(() => copyOf(schema) as realZ.ZodType);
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
  const loop: Loop = { ...START };
  const parts: PropertyDescriptorMap = {};
  const keep = (key: string, value: unknown) =>
    (parts[key] = { value, configurable: true, enumerable: true, writable: true });

  for (const key of ITEMS) {
    const item = def[key] as $ZodType | undefined;
    // Zod names no place in a set, so the other side of an intersection can take a problem of its items: it gets all
    if (item) keep(key, def.type === 'set' ? copyOf(item) : itemOf(loop, copyOf(item)));
  }
  for (const key of PARTS) {
    const part = def[key];
    if (part) keep(key, Array.isArray(part) ? part.map(copyOf) : copyOf(part));
  }
  const copyField = (field: $ZodType) => fieldOf(loop, copyOf(field));
  if (def['items']) keep('items', (def['items'] as $ZodType[]).map(copyField));
  if (def.type === 'object') keep('shape', fieldsOf(def as unknown as { shape: Shape }, copyField));
  if (def['out']) keep('out', nextOf(copyOf(def['out'] as $ZodType)));
  if (def.type === 'lazy') keep('getter', () => copyOf((original as unknown as { innerType: $ZodType }).innerType));
  if (def['keyType']) {
    const key = copyOf(def['keyType'] as $ZodType);
    // A loose record takes a wrong key, and one with a list of its keys names all others in one problem
    if (def.type === 'record' && (def['mode'] as unknown) !== 'loose' && !key._zod.values) {
      keep('keyType', keyOf(loop, key));
    }
  }
  if (Object.keys(parts).length === 0) return schema;
  if (needsAllProblems(original)) {
    if (isRecursive(schema)) throw NO_COPY;
    return schema;
  }

  const { _cachedInner, ...own } = Object.getOwnPropertyDescriptors(def);
  const build = (changed: PropertyDescriptorMap) =>
    new original.constr(Object.defineProperties({}, { ...own, ...changed })) as $ZodType;
  const copy = build(parts);
  if (isReplaced(original, copy._zod, build(emptied(parts))._zod)) throw NO_COPY;
  if (def.type === 'object' || def['items'] || ITEMS.some((key) => def[key])) {
    // An item can start another loop of the same schema
    around(copy._zod, () => {
      const outer = { ...loop };
      Object.assign(loop, START);
      return () => Object.assign(loop, outer);
    });
  }
  if (def.type === 'union' || def.type === 'catch') {
    around(copy._zod, (reading) => {
      reading.replacing++;
      return () => reading.replacing--;
    });
  }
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
 * Whether a function of the host can see the problems of the schema: it has to get all of them, as it can count them or
 * take them away. A pipe from one schema to another is here as well, as it can lose a problem on the way, and an
 * intersection that is not sure to merge what its sides make of a value in the same way.
 */
function needsAllProblems({ def, traits }: Zod): boolean {
  const { type, in: from, out, left, right, catchValue, checks = [] } = def as Def & { checks?: $ZodCheck[] };
  if (!isOfZod(traits) || !checks.every(isHarmless)) return true;
  if (type === 'catch') return !(catchValue as unknown as Record<string, unknown>)['~constantCatch'];
  if (type === 'intersection') return ![left, right].every((side) => isSureToMerge(side as $ZodType));
  if (type !== 'pipe' || (from as $ZodType)._zod.def.type === 'transform') return false;
  const { transform } = (out as $ZodType)._zod.def as { transform?: (value: unknown) => unknown };
  // A second parameter holds the problems
  return transform?.length !== 1 || hasMoreParameters(String(transform));
}

const IN_BRACKETS = /\{[^{}]*\}|\[[^[\]]*\]/g;

/** Whether a function has a parameter that its `length` does not count: one with a default value, a rest, `arguments`. */
function hasMoreParameters(source: string): boolean {
  const [parameters] = source.split(/=>|\)\s*\{/, 1);
  // The names that the first one takes a value apart into do not count
  const ownNames = parameters.replace(IN_BRACKETS, '').replace(IN_BRACKETS, '');
  return ownNames.includes(',') || /\barguments\b/.test(source);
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

/** By its names a class of Zod, and not one that the host made with `z.core.$constructor()`. */
const isOfZod = (traits?: Set<string>) =>
  traits !== undefined && [...traits].every((name) => name in realZ || name in realZ.core);

/** A check of Zod, or a `refine()`, which gets the value only. Not one with a condition of the host. */
function isHarmless({ _zod: check }: $ZodCheck): boolean {
  const { constr, traits } = check as unknown as { constr: new (def: object) => $ZodCheck; traits?: Set<string> };
  const def = check.def as { check: string; fn?: unknown; when?: unknown };
  if (!isOfZod(traits)) return false;
  if (def.check === 'custom') return Boolean(def.fn) && !def.when;
  return !def.when || String(def.when) === String(new constr({ ...def, when: undefined })._zod.def.when);
}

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
  return !hasOneFunction && String(original.run) !== String(copy.run);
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
function fieldsOf(def: { shape: Shape }, copyField: (field: $ZodType) => $ZodType): object {
  const declared = declaredShapeOf(def);
  const fields = Object.getOwnPropertyDescriptors(declared ?? def.shape) as Record<PropertyKey, PropertyDescriptor>;
  for (const name of Reflect.ownKeys(fields)) {
    const { value, enumerable } = fields[name];
    fields[name] =
      declared && value
        ? { value: copyField(value as $ZodType), enumerable }
        : { get: () => copyField(def.shape[name]), enumerable };
  }
  return Object.defineProperties({}, fields);
}

/** The state of Zod's loop over the items or fields. That one never waits, so one runs at a time. */
interface Loop {
  isOver: boolean;
  /** What the problems so far tell, see {@link toldBy}. */
  told: number;
  hasWrongKey: boolean;
  /** Whether the key of the next value is a wrong one whose problem is left out. */
  isSkipped: boolean;
}

const START: Loop = { isOver: false, told: 0, hasWrongKey: false, isSkipped: false };

/** Calls `start` before each run of a schema, and what that gives after it. */
function around(zod: Zod, start: (reading: Reading) => () => void): void {
  const { run } = zod;
  zod.run = (payload, ctx) => {
    const end = start(readingOf(ctx));
    try {
      return run(payload, ctx);
    } finally {
      end();
    }
  };
}

/**
 * The schema of the items. After the first wrong one of a loop, it leaves the others unread. Inside of a schema that
 * takes another value for a wrong one, it reads them all, as Zod does, and leaves out problems that tell nothing new.
 */
function itemOf(loop: Loop, item: $ZodType): $ZodType {
  return withRun(item, (payload, ctx) => {
    if (loop.isOver || loop.isSkipped) {
      loop.isSkipped = false;
      return payload;
    }
    const result = item._zod.run(payload, ctx);
    if (result instanceof Promise || result.issues.length === 0) return result;
    const reading = readingOf(ctx);
    if (reading.replacing > 0) {
      const before = loop.told;
      loop.told |= toldBy(result.issues);
      return loop.told === before ? { ...result, issues: [] } : result;
    }
    loop.isOver = true;
    reading.ended++;
    // No check then runs on the value, as it would see unread items
    for (const issue of result.issues) Object.assign(issue, { continue: false });
    return result;
  });
}

/** The schema of a field, as {@link itemOf}. Zod can drop the problems of a missing one, so they are not counted. */
function fieldOf(loop: Loop, field: $ZodType): $ZodType {
  const item = itemOf(loop, field);
  return withRun(field, (payload, ctx) => (payload.value === undefined ? field : item)._zod.run(payload, ctx));
}

/** The schema of the keys of a record, as {@link itemOf}: after a wrong key, the others are not read or not named. */
function keyOf(loop: Loop, key: $ZodType): $ZodType {
  return withRun(key, (payload, ctx) => {
    if (loop.isOver) return payload;
    const { value } = payload;
    const result = key._zod.run(payload, ctx);
    if (result instanceof Promise || result.issues.length === 0) return result;
    const reading = readingOf(ctx);
    // Zod tries it as a number next
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) return result;
    if (reading.replacing === 0) {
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
function toldBy(issues: ParsePayload['issues']): number {
  let told = 1;
  for (const { continue: goesOn, code } of issues as (ParsePayload['issues'][number] & Pick<$ZodIssue, 'code'>)[]) {
    told |= (goesOn !== true ? 2 : 0) | (code !== 'unrecognized_keys' ? 4 : 0);
  }
  return told;
}

/** What a pipe hands its value to, such as a transform. Zod can do so despite a problem, but not with unread items. */
function nextOf(next: $ZodType): $ZodType {
  return withRun(next, (payload, ctx) =>
    payload.issues.some((issue) => issue.continue === false) ? payload : next._zod.run(payload, ctx),
  );
}

function withRun(schema: $ZodType, run: Run): $ZodType {
  return Object.create(schema, { _zod: { value: Object.create(schema._zod, { run: { value: run } }) } }) as $ZodType;
}
