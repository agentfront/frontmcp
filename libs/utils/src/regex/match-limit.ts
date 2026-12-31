import { LinearPatterns, matchStepsOf, MAX_KNOWN_LENGTH, PatternReads, tryRepeatedTexts } from './match-steps';
import { readReferences, segmentOf, textOf, type KeywordPlace, type SchemaReader } from './plain-references';

/** The most steps that matching all texts of one value with the patterns of its schema can take: about a second. */
export const MAX_MATCH_STEPS = 200_000_000;

/** A text that is not matched with a pattern of its schema: where it is, as keys from the root, and why. */
export interface UnmatchedText {
  path: (string | number)[];
  message: string;
  /** For a log, where neither the text nor its keys belong. None where the value has too many parts. */
  pattern?: PatternPlace;
}

/** A pattern of a JSON Schema, and where it is in the schema, as a JSON Pointer. */
export interface PatternPlace {
  pattern: string;
  path: string;
}

/** The flags that the patterns of a schema are matched with, by the text of each: a JSON Schema has no place for them. */
export type PatternFlags = ReadonlyMap<string, ReadonlySet<string>>;

/** The first text found in a value that is not matched with a pattern of its schema; undefined where there is none. */
export interface MatchLimitCheck {
  (value: unknown): UnmatchedText | undefined;
  /** The keyword for which it refuses every value: see {@link uncountedKeywordIn}. */
  readonly uncounted?: KeywordPlace;
}

/**
 * The one rule for a caller's texts and the patterns of a JSON Schema (`pattern`, and `patternProperties` for names),
 * whatever validator checks the value after it. A pattern whose matching time is shown to grow in proportion to the text
 * has no limit. For any other, the steps that matching the text can take are counted first, up to the first match, and
 * all texts of a value together can take {@link MAX_MATCH_STEPS}, with the steps it takes to find and count them.
 *
 * Returns undefined for a schema where every pattern is of the first kind. A value with a text above the limit has to be
 * refused, as that text was not matched. Every schema that can apply to a text counts, each branch of an `anyOf` too, and
 * one that several of them refer to counts as often. Where the schema has a keyword of {@link uncountedKeywordIn}, every
 * value is refused.
 *
 * @param reader - What checks the value after it. Without one, the limit holds for each of them, and takes the fewest forms
 *   of a `$ref`: see {@link readReferences}
 * @param flags - The flags of the patterns that a library matches. A validator reads any other with `u` or without it
 */
export function matchLimitCheck(
  schema: unknown,
  reader?: SchemaReader,
  flags?: PatternFlags,
): MatchLimitCheck | undefined {
  const limits = new SchemaLimits(schema, reader, flags);
  const { uncounted } = limits;
  if (uncounted) {
    const message =
      `its texts are not matched with the patterns of its schema: they are not counted where that has ` +
      `${uncounted.keyword} at ${uncounted.path || '/'}`;
    return Object.assign(() => ({ path: [], message }), { uncounted });
  }
  return limits.hasAny ? (value) => new ValueReader(limits, reader).firstUnmatched(value) : undefined;
}

/**
 * The first keyword of a schema that {@link matchLimitCheck} does not follow, where the schema has a pattern with a limit:
 * `$dynamicRef`, `$recursiveRef`, or a `$ref` of another form than {@link readReferences} takes for the same reader. What
 * applies to a text there depends on the reader.
 */
export function uncountedKeywordIn(schema: unknown, reader?: SchemaReader): KeywordPlace | undefined {
  return matchLimitCheck(schema, reader)?.uncounted;
}

/**
 * The first `$dynamicRef` that the validator can come to; undefined where there is none. One that only stands in an example,
 * in another value or in an unknown keyword is not among them, unless a `$ref` leads there. Where the schema has a `$ref`
 * that is not followed, each of them is: that one could lead there, and so could others that are not looked at then.
 */
export function dynamicRefIn(schema: unknown, reader: SchemaReader): unknown {
  const references = readReferences(schema, reader);
  const schemas = 'unread' in references ? partsOf(schemasIn(schema, NAME_LISTS)) : [...references.applied];
  return schemas.map(({ $dynamicRef }) => $dynamicRef).find((it) => it !== undefined);
}

/** A text can need so many characters without being a long one. */
export const SLOW_TEXT_LENGTH = 1_000;

/**
 * The most steps that the search for slow patterns can take in a minute: as many as all texts of a value. It only finds
 * what a warning names. Many patterns take none of them, and one such as `^[^,]+(,\s*[^,]+)*$` some hundred thousand.
 */
const MAX_SEARCH_STEPS = MAX_MATCH_STEPS;
const searched = { since: 0, steps: 0 };
/** Whether a pattern was found to be slow: schemas repeat their patterns. A long one is known in its schema only. */
const tried = new Map<string, boolean>();
const MAX_TRIED = 1_000;

/** The keywords with a value, not a schema, and those with a schema for each name. */
const DATA = new Set(['const', 'enum', 'default', 'examples', 'example', 'dependentRequired']);
/** Those of them that no `$ref` finds a schema in. */
const NAME_LISTS = new Set(['dependentRequired']);
const NAMED_SCHEMAS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
]);

/**
 * The patterns of a schema that its author should write in another way: see {@link matchLimitCheck}. Each is tried with
 * texts of {@link SLOW_TEXT_LENGTH} characters that repeat one or two, so one that only other texts are slow for is not
 * among them. The schemas of a server share the end of the search: no more is tried in the same minute after
 * {@link MAX_SEARCH_STEPS}. A value is counted all the same.
 */
export function slowPatternsIn(schema: unknown): PatternPlace[] {
  const found: PatternPlace[] = [];
  const linear = new LinearPatterns();
  const triedHere = new Map<string, boolean>();
  if (Date.now() - searched.since > 60_000) Object.assign(searched, { since: Date.now(), steps: 0 });
  for (const { pattern, path } of patternPlacesIn(schema)) {
    const known = pattern.length > MAX_KNOWN_LENGTH ? triedHere : tried;
    if (!known.has(pattern) && searched.steps <= MAX_SEARCH_STEPS) {
      const isSlow = readingsOf(pattern).some((reading) => {
        if (linear.has(reading)) return false;
        const result = tryRepeatedTexts(reading, SLOW_TEXT_LENGTH, MAX_MATCH_STEPS);
        searched.steps += result.steps;
        return result.isSlow;
      });
      if (known.size >= MAX_TRIED) known.clear();
      known.set(pattern, isSlow);
    }
    if (known.get(pattern)) found.push({ pattern, path });
  }
  return found;
}

function* patternPlacesIn(schema: unknown): Generator<PatternPlace & { holder: Json }> {
  for (const { part, path } of schemasIn(schema)) {
    for (const pattern of patternsIn(part)) yield { pattern, path, holder: part };
  }
}

/** Every schema in `schema`, itself included, and where it is. What stands in a keyword of `data` is none. */
function* schemasIn(schema: unknown, data: ReadonlySet<string> = DATA): Generator<{ part: Json; path: string }> {
  const seen = new Set<unknown>();
  const open = [{ part: schema, path: '', isSchema: true }];
  for (const { part, path, isSchema } of open) {
    if (!isObject(part) || seen.has(part)) continue;
    seen.add(part);
    if (isSchema && isRecord(part)) yield { part, path };
    for (const [key, inner] of Object.entries(part)) {
      if (isSchema && data.has(key)) continue;
      const isNamed = isSchema && NAMED_SCHEMAS.has(key);
      open.push({
        part: inner,
        path: `${path}/${segmentOf(key)}`,
        isSchema: !isNamed,
      });
    }
  }
}

const partsOf = (places: Iterable<{ part: Json }>): Json[] => [...places].map(({ part }) => part);

type Json = Record<string, unknown>;

/** A part of a value. The name of a property has its object as `parent`, and no `key`. */
interface Place {
  value: unknown;
  parent?: Place;
  key?: string | number;
}

type TextPlace = Place & { value: string };

/** Validators read a pattern with or without the flag `u`: the ways it is valid in. */
type Readings = RegExp[];
/** Without these in the pattern and in the text, both ways take the same steps. */
const UNICODE_ESCAPE = /\\[pPu]/;
const SURROGATE = /[\ud800-\udfff]/;

/** The schemas that apply to a part of a value, each with how often a validator can read the part with it. */
type Schemas = Map<Json, number>;

/** A validator that follows schemas which apply each other to the same value ends with its stack, long before this. */
const MAX_LOOPS = 10_000;

/** What it takes to find the texts of a value, as steps of a matcher: for each schema that is looked at in a place. */
const STEPS_TO_LOOK = 20;

/** The patterns with a limit in one schema, and where they are. */
class SchemaLimits {
  /** Every pattern of the schema, with the ways to read it. */
  readonly patterns = new Map<string, Readings>();
  readonly counted = new Set<string>();
  private readonly linear = new LinearPatterns();
  /** The parts of the schema that have a pattern with a limit, in themselves or in what they hold or refer to. */
  private readonly limited = new Set<unknown>();
  private readonly besides = new Map<Json, Json[]>();
  /** Where each `$ref` leads. */
  private readonly targets: ReadonlyMap<Json, unknown> = new Map();
  /** A keyword that is not followed: then nothing is known of the texts. */
  readonly uncounted?: KeywordPlace;

  constructor(
    readonly root: unknown,
    reader?: SchemaReader,
    private readonly flags?: PatternFlags,
  ) {
    const parts = new Set([root]);
    for (const part of parts) {
      if (isRecord(part)) this.readPatterns(part);
      for (const inner of valuesOf(part)) if (isObject(inner)) parts.add(inner);
    }
    if (this.counted.size === 0) return;
    const references = readReferences(root, reader);
    if ('unread' in references) {
      this.uncounted = references.unread;
      return;
    }
    const { applied, dynamic, targets } = references;
    if (dynamic) {
      // It can lead to any schema, but not to an example or another value, unless a `$ref` leads there too
      const schemas = [...applied, ...partsOf(schemasIn(root))];
      if (schemas.some((part) => patternsIn(part).some((it) => this.counted.has(it)))) this.uncounted = dynamic;
      return;
    }
    this.targets = targets;

    const holders = new Map<unknown, unknown[]>();
    for (const part of parts) {
      const referred = isRecord(part) ? this.referredBy(part) : [];
      for (const inner of [...valuesOf(part), ...referred]) {
        const known = holders.get(inner);
        if (known) known.push(part);
        else if (isObject(inner)) holders.set(inner, [part]);
      }
      if (isRecord(part) && patternsIn(part).some((it) => this.counted.has(it))) this.limited.add(part);
    }
    for (const part of this.limited) holders.get(part)?.forEach((holder) => this.limited.add(holder));
  }

  get hasAny(): boolean {
    return this.has(this.root);
  }

  has(schema: unknown): schema is Json {
    return this.limited.has(schema);
  }

  private readPatterns(part: Json): void {
    for (const pattern of patternsIn(part)) {
      if (this.patterns.has(pattern)) continue;
      const readings = readingsOf(pattern, this.flags?.get(pattern));
      this.patterns.set(pattern, readings);
      if (!readings.every((reading) => this.linear.has(reading))) this.counted.add(pattern);
    }
  }

  private referredBy(schema: Json): unknown[] {
    return this.targets.has(schema) ? [this.targets.get(schema)] : [];
  }

  /** The schemas that `schema` applies to the same value, as far as they have limits: one twice where it stands twice. */
  beside(schema: Json): Json[] {
    let found = this.besides.get(schema);
    if (!found) {
      const held = IN_PLACE_LISTS.flatMap((keyword) => valuesOf(schema[keyword]));
      const all = [...IN_PLACE.map((keyword) => schema[keyword]), ...held, ...this.referredBy(schema)];
      found = all.filter((inner) => this.has(inner));
      this.besides.set(schema, found);
    }
    return found;
  }

  /** Where a pattern of `holder` is; the first place with that pattern for a schema that stands for all. */
  placeOf(pattern: string, holder: Json): PatternPlace | undefined {
    let first: PatternPlace | undefined;
    for (const place of patternPlacesIn(this.root)) {
      if (place.pattern !== pattern) continue;
      if (place.holder === holder) return { pattern, path: place.path };
      first ??= { pattern, path: place.path };
    }
    return first;
  }

  /** The ways to read a pattern that can take other steps for `text`, or answer otherwise. */
  readingsFor(pattern: string, text: string): Readings {
    const readings = this.patterns.get(pattern) ?? [];
    const isEach = this.flags?.has(pattern) || UNICODE_ESCAPE.test(pattern) || SURROGATE.test(text);
    return isEach ? readings : readings.slice(0, 1);
  }
}

/** Reads one value with the limits of its schema. */
class ValueReader {
  private steps = 0;
  /** For each pattern, the most steps that a short text took. */
  private readonly slowest = new Map<string, number>();
  private readonly reads = new PatternReads();
  /** What is still to be read, and what to do behind the parts of a value. */
  private readonly open: ({ place: Place; schemas: Schemas } | (() => void))[] = [];
  /** The values that hold the one that is read, each with the schemas it is read with there. */
  private readonly holders = new Map<unknown, Schemas[]>();

  constructor(
    private readonly limits: SchemaLimits,
    private readonly reader?: SchemaReader,
  ) {}

  firstUnmatched(value: unknown): UnmatchedText | undefined {
    let found = this.read({ value }, this.inPlace([[this.limits.root, 1]]));
    for (let next = this.open.pop(); next && !found; next = this.open.pop()) {
      if (typeof next === 'function') next();
      else found = this.readParts(next.place, next.schemas);
    }
    return found;
  }

  /** `starts` and all that apply to the same value beside them, as far as they have limits. */
  private inPlace(starts: [unknown, number][]): Schemas {
    const schemas: Schemas = new Map();
    let isWhole = true;
    for (const [schema, times] of starts) {
      if (!this.limits.has(schema)) continue;
      this.steps += STEPS_TO_LOOK;
      add(schemas, schema, times);
      isWhole &&= this.limits.beside(schema).length === 0;
    }
    return isWhole ? schemas : this.withBeside(schemas);
  }

  /** Adds what `schemas` apply to the same value, as often as they do. */
  private withBeside(schemas: Schemas): Schemas {
    /** Each schema behind all that it applies, and whether these are still being followed. */
    const followed: Json[] = [];
    const isFollowed = new Map<Json, boolean>();
    let hasLoop = false;
    const open: (Json | (() => void))[] = [...schemas.keys()];
    for (let next = open.pop(); next; next = open.pop()) {
      if (typeof next === 'function') {
        next();
        continue;
      }
      const schema: Json = next;
      this.steps += STEPS_TO_LOOK;
      if (isFollowed.has(schema)) {
        hasLoop ||= isFollowed.get(schema) === true;
        continue;
      }
      isFollowed.set(schema, true);
      open.push(() => {
        isFollowed.set(schema, false);
        followed.push(schema);
      });
      for (const inner of this.limits.beside(schema)) open.push(inner);
    }
    for (const schema of followed.reverse()) {
      for (const inner of this.limits.beside(schema)) add(schemas, inner, schemas.get(schema) ?? 0);
    }
    if (hasLoop) for (const [schema, times] of schemas) schemas.set(schema, times * MAX_LOOPS);
    return schemas;
  }

  /** Counts a text that a validator matches with a pattern of `schema` so many times. */
  private count(schema: Json, pattern: string, place: TextPlace, times: number): UnmatchedText | undefined {
    if (!this.limits.counted.has(pattern)) return undefined;
    const before = this.slowest.get(pattern) ?? 0;
    for (const reading of this.limits.readingsFor(pattern, place.value)) {
      this.steps += this.reads.stepsToRead(reading);
      const matching = { times, slowest: before };
      const { cost, slowest } = matchStepsOf(reading, place.value, MAX_MATCH_STEPS - this.steps, matching);
      this.steps += cost;
      if (slowest > before) this.slowest.set(pattern, slowest);
    }
    if (this.steps <= MAX_MATCH_STEPS) return undefined;
    // The length that a schema gives a text says nothing of a name with its pattern
    const maxLength = schema['pattern'] === pattern ? schema['maxLength'] : undefined;
    const message = messageOf(place, pattern, maxLength);
    return { path: pathOf(place), message, pattern: this.limits.placeOf(pattern, schema) };
  }

  /** Reads a text at once, and opens anything else. */
  private read(place: Place, schemas: Schemas): UnmatchedText | undefined {
    if (isObject(place.value) && schemas.size > 0) this.open.push({ place, schemas });
    if (!isText(place)) return undefined;
    // Branches of a union often have one pattern: its steps are counted once, for all of them
    const matched = new Map<string, { schema: Json; times: number }>();
    for (const [schema, times] of schemas) {
      const { pattern } = schema;
      if (typeof pattern !== 'string') continue;
      const { schema: first, times: before } = matched.get(pattern) ?? { schema, times: 0 };
      matched.set(pattern, { schema: first, times: before + times });
    }
    for (const [pattern, { schema, times }] of matched) {
      const found = this.count(schema, pattern, place, times);
      if (found) return found;
    }
    return undefined;
  }

  private readParts(place: Place, schemas: Schemas): UnmatchedText | undefined {
    const { value } = place;
    const before = this.holders.get(value);
    // A validator goes round there until its stack ends, and matches the texts once more each time
    if (before?.some((applied) => [...schemas.keys()].some((schema) => applied.has(schema)))) {
      return {
        path: pathOf(place),
        message: 'the value holds itself, so its texts are not matched with their patterns',
      };
    }
    const opened = this.open.length;
    const found = Array.isArray(value) ? this.readItems(place, value, schemas) : this.readProperties(place, schemas);
    if (this.open.length > opened) {
      this.holders.set(value, [...(before ?? []), schemas]);
      this.open.splice(opened, 0, () => (before ? this.holders.set(value, before) : this.holders.delete(value)));
    }
    return found;
  }

  private readItems(parent: Place, items: unknown[], schemas: Schemas): UnmatchedText | undefined {
    const at = (index: number): Schemas => {
      const inner: [unknown, number][] = [];
      for (const [schema, times] of schemas) {
        for (const ofItem of itemSchemas(schema, index)) inner.push([ofItem, times]);
        const { items: others, prefixItems } = schema;
        // `@cfworker/json-schema` reads those from the first one on that breaks `prefixItems` with `items` too
        const isTwofold = this.reader === undefined || this.reader === 'cfworker';
        if (isTwofold && Array.isArray(prefixItems) && index < prefixItems.length) inner.push([others, times]);
      }
      return this.inPlace(inner);
    };
    let firsts = 0;
    for (const schema of schemas.keys()) firsts = Math.max(firsts, firstItemsOf(schema).length);
    const rest = at(Infinity);
    const length = rest.size > 0 ? items.length : Math.min(items.length, firsts);
    for (let key = 0; key < length; key++) {
      const found = this.read({ value: items[key], parent, key }, key < firsts ? at(key) : rest) ?? this.tooBig(parent);
      if (found) return found;
    }
    return undefined;
  }

  private readProperties(parent: Place, schemas: Schemas): UnmatchedText | undefined {
    const ofNames: [unknown, number][] = [];
    for (const [{ propertyNames }, times] of schemas) ofNames.push([propertyNames, times]);
    const names = this.inPlace(ofNames);
    for (const [key, value] of Object.entries(parent.value as Json)) {
      const name = { value: key, parent };
      const inner = this.read(name, names) ?? this.inName(name, schemas);
      const found = Array.isArray(inner) ? this.read({ value, parent, key }, this.inPlace(inner)) : inner;
      const unmatched = found ?? this.tooBig(parent);
      if (unmatched) return unmatched;
    }
    return undefined;
  }

  /** The schemas of a property. The patterns of `patternProperties` say which, so they are matched here too. */
  private inName(name: TextPlace, schemas: Schemas): UnmatchedText | [unknown, number][] {
    const key = name.value;
    const inner: [unknown, number][] = [];
    for (const [schema, times] of schemas) {
      const { properties, patternProperties, additionalProperties, unevaluatedProperties } = schema;
      let isDeclared = isRecord(properties) && Object.hasOwn(properties, key);
      if (isDeclared) inner.push([(properties as Json)[key], times]);
      // A validator matches a name once more to know whether it is an additional one
      const matches = additionalProperties === undefined ? times : 2 * times;
      for (const [pattern, ofPattern] of Object.entries(isRecord(patternProperties) ? patternProperties : {})) {
        this.steps += STEPS_TO_LOOK;
        const tooLong = this.count(schema, pattern, name, matches + 1);
        if (tooLong) return tooLong;
        const answers = this.limits.readingsFor(pattern, key).map((reading) => reading.test(key));
        if (answers.includes(true)) inner.push([ofPattern, times]);
        if (!answers.includes(false)) isDeclared = true;
      }
      inner.push([unevaluatedProperties, times], [isDeclared ? undefined : additionalProperties, times]);
    }
    this.steps += schemas.size * STEPS_TO_LOOK;
    return inner;
  }

  /** Ends a value with so many parts, or schemas for them, that to look for its texts takes as long as they can. */
  private tooBig(place: Place): UnmatchedText | undefined {
    if (this.steps <= MAX_MATCH_STEPS) return undefined;
    const message =
      'the texts from here on are not matched with their patterns: to find them can take more steps than the ' +
      `${MAX_MATCH_STEPS} that all texts of one call can take`;
    return { path: pathOf(place), message };
  }
}

function add(schemas: Schemas, schema: Json, times: number): void {
  schemas.set(schema, (schemas.get(schema) ?? 0) + times);
}

/** The keywords that hold a schema for the same value, and those that hold a list or a map of them. */
const IN_PLACE = ['not', 'if', 'then', 'else'];
const IN_PLACE_LISTS = ['allOf', 'anyOf', 'oneOf', 'dependentSchemas', 'dependencies'];

/** The schemas an array starts with, one for each item: `prefixItems`, or a list as `items` before 2020-12. */
function firstItemsOf({ items, prefixItems }: Json): unknown[] {
  return [items, prefixItems].find(Array.isArray) ?? [];
}

function itemSchemas(schema: Json, index: number): unknown[] {
  const { items, additionalItems, contains, unevaluatedItems } = schema;
  const firsts = firstItemsOf(schema);
  const own = index < firsts.length ? firsts[index] : Array.isArray(items) ? additionalItems : items;
  return [own, contains, unevaluatedItems];
}

function patternsIn({ pattern, patternProperties }: Json): string[] {
  const names = isRecord(patternProperties) ? Object.keys(patternProperties) : [];
  // `@cfworker/json-schema` makes a text of a list
  return typeof pattern === 'string' || Array.isArray(pattern) ? [textOf(pattern), ...names] : names;
}

/** With the flags of the library. A pattern that only `v` can read is read as a validator does. */
function readingsOf(pattern: string, ofLibrary?: ReadonlySet<string>): Readings {
  const read = (flags: string[]) => flags.flatMap((it) => regExpOf(pattern, it) ?? []);
  const own = read([...(ofLibrary ?? [])].map((it) => it.replace('v', 'u').replace(/[gy]/g, '')));
  return own.length > 0 ? own : read(['u', '']);
}

/** Undefined for one the validator cannot read either: it says so itself, or leaves it out. */
function regExpOf(pattern: string, flags: string): RegExp | undefined {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return undefined;
  }
}

function pathOf(place: Place): (string | number)[] {
  const path: (string | number)[] = [];
  for (let at: Place | undefined = place; at; at = at.parent) if (at.key !== undefined) path.push(at.key);
  return path.reverse();
}

/** As a schema counts them: an emoji is one character. */
function lengthOf(text: string): number {
  let length = 0;
  for (const _ of text) length++;
  return length;
}

/** `ownLimit` is the `maxLength` beside the pattern. */
function messageOf({ parent, key, value }: TextPlace, pattern: string, ownLimit: unknown): string {
  const length = lengthOf(value);
  const text = `${parent && key === undefined ? 'a property name' : 'a text'} of ${length} characters`;
  if (typeof ownLimit === 'number' && ownLimit < length) return `${text} is longer than its maxLength of ${ownLimit}`;
  return (
    `${text} is not matched with the pattern ${pattern}: that can take more steps than the ${MAX_MATCH_STEPS} ` +
    'that all texts of one call can take'
  );
}

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const isRecord = (value: unknown): value is Json => isObject(value) && !Array.isArray(value);
const isText = (place: Place): place is TextPlace => typeof place.value === 'string';
const valuesOf = (value: unknown): unknown[] => (isObject(value) ? Object.values(value) : []);
