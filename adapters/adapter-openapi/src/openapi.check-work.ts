/** How much work it is to check a value with a schema, counted before the check runs. */

type Json = Record<string, unknown>;

/**
 * The most steps that the check of one value takes, unless the host sets another limit. A step is about 0.1 microseconds:
 * one constant or one type that one part of the value is compared with.
 */
export const MAX_CHECK_STEPS = 800_000;

/** The highest limit that a host can set: a check of about a second, which nothing else of the process runs beside. */
export const HIGHEST_CHECK_STEPS = 10_000_000;

// What Zod takes for each part of a check, in steps. Measured, and rounded up.
const STEPS = {
  number: 4,
  integer: 10,
  /** Each limit of a number beside its type; `multipleOf` takes more. */
  limitOfNumber: 3,
  multipleOf: 10,
  /** The limits of a text beside its type: a length, a pattern or a format. A URL is read to its parts. */
  limitOfText: 4,
  url: 9,
  union: 2,
  list: 4,
  /** A place of a list that has an item of its own schema. */
  absentPlace: 2,
  object: 3,
  /** A list or an object is read twice where its items, or its names, have a limit of their own. */
  guard: 8,
  /** A declared name that the object does not have, and one with a default. */
  absentName: 0.5,
  absentDefault: 5,
  /** What is in a default that is filled in: each item of a list, and each name of an object. */
  itemOfDefault: 0.5,
  nameOfDefault: 2,
  /** A name of an object that is compared with one pattern, or with the schema of all names. */
  patternOfName: 11,
  schemaOfName: 7,
  /** Each item that `contains` reads, or `uniqueItems` compares. */
  contained: 4,
  unique: 10,
  partOfUnique: 12,
  /** Each pair of long items, which have one hash: see {@link LENGTH_OF_ONE_HASH}. */
  pairOfLong: 1,
  /** What two schemas make of one value is put together. */
  merge: 3,
  mergeAround: 10,
  mergeOfObject: 10,
  nameOfMerge: 3,
  mergeOfList: 2,
  itemOfMerge: 0.5,
  /** To name the problems of a union that refuses a value: those of each of its branches too. */
  problemsOfUnion: 4,
  problemOfBranch: 3,
  /** To hold the problem of a branch, up to two kilobytes, until the union around it takes the value or is refused. */
  heldBranch: 40,
  /** A limit that an item breaks: the check goes on to the other items, and keeps the problem. */
  problemOfItem: 12,
  /** The same for a name of one object. */
  problemOfName: 35,
  /** Each level around such a problem writes its name or its place to it, before those of the levels within. */
  problemOfLevel: 1,
  problemOfLevels: 0.05,
};

/** So many characters that a pattern or a format reads are a step. */
const CHARACTERS_OF_STEP = 50;
/** So many characters of a text that are compared with those of a listed one of its length are a step. */
const COMPARED_CHARACTERS_OF_STEP = 1_000;
/**
 * JavaScript has one hash for all texts of one length from this one on: where Zod looks for equal items by their text, each
 * is compared with every other one of its length.
 */
const LENGTH_OF_ONE_HASH = 16_000;
/** The text of a number, and what stands around each part of an item, have at most so many characters. */
const CHARACTERS_OF_PART = 32;
/** To put two objects together, Zod looks for each name of one in the list of those of the other: so many are a step. */
const COMPARED_NAMES_OF_STEP = 180;

/**
 * What a check takes of the call stack, in hundredths of a level, which is up to a kilobyte once the code has run. Zod makes
 * a function for each object, with some 43 bytes for each name.
 */
const LEVEL = 100;
/** So many names of an object are in a level already, and each of the others takes more. */
const NAMES_OF_LEVEL = 5;
const LEVEL_OF_NAME = 4;
const LEVEL_OF_PATTERN = 15;
const LEVEL_OF_CONTAINS = 40;
/** For schemas that are tried with one value: a union, of which one is in a level already, and each of an `allOf`. */
const LEVEL_OF_UNION = 25;
const LEVEL_OF_ALL = 15;
/**
 * A value that its schema reads through more is refused, as the check could use up the call stack. At this limit a check
 * took 22 to 56% of the stack of Node.js once its code had run, and 55 to 80% at the first run.
 */
const MOST_LEVELS = 500 * LEVEL;

/** An object whose schema declares more properties is above that limit by itself: no value in its place is checked. */
export const MOST_PROPERTIES = NAMES_OF_LEVEL + (MOST_LEVELS - LEVEL) / LEVEL_OF_NAME;

/** Whether the check of an object, with what is in it left out, is above the limit of levels. */
export function isTooWide(names: number, patterns = 0): boolean {
  return levelsOf(names, patterns) > MOST_LEVELS;
}

function levelsOf(names: number, patterns = 0): number {
  return LEVEL + Math.max(0, names - NAMES_OF_LEVEL) * LEVEL_OF_NAME + patterns * LEVEL_OF_PATTERN;
}

/** The steps that one schema, with every schema that it tries on the same value, takes for that value alone. */
class Work {
  text = 1;
  number = 1;
  list = 1;
  object = 1;
  /** For `null`, `true` and `false`. */
  other = 1;
  /** How many times the characters of a text are read. */
  readings = 0;
  /** How many characters the listed texts have that a long text is compared with. */
  listed = 0;
  /** To name its problems, where a schema around it tries others when this one refuses the value. */
  problem = 0;
  /** How many branches of unions can refuse the value, whose problems are held at the same time. */
  branches = 0;
  /** The least that it takes for any value, where it has a union. */
  least = 0;
  /** How many limits one value can break that do not end the check of a list around it. */
  limits = 0;
  /** How many times what two schemas make of the value is put together. */
  merges = 0;
  /** What the schemas that are tried with the value take of the call stack, around those of what is in it. */
  around = 0;
  /** To fill in the default for a missing value; none without one. */
  ofDefault = 0;
  /** To put it together with what another schema makes of the value, each time. */
  mergeOfDefault = 0;
  /** What those of them do that read what is in the value. */
  inner?: InnerWork = undefined;
}

/** What a schema does with what is in a list or an object. */
class InnerWork {
  items?: WorkOfItems = undefined;
  fields?: WorkOfFields = undefined;
  /** Of several schemas that are tried with the value. */
  each?: InnerWork[] = undefined;
}

interface WorkOfItems {
  levels: number;
  firsts: Work[];
  rest: Work;
  contains?: Work;
  isUnique: boolean;
  /** The most that the problems of one item take: the check ends at the first wrong one. */
  problem: number;
}

interface WorkOfFields {
  levels: number;
  named: Map<string, Work>;
  /** The schemas of the names that have a default. */
  defaults?: [string, Work][];
  others: Work;
  /** A pattern applies to the names it matches, which is known only once they are matched: each counts for every name. */
  patterns?: Work[];
  /** What the two schemas of a pattern and of the other names make of the object is put together, so many times. */
  merges: number;
  names?: Work;
  /** What each name takes, beside what its value does. */
  ofName: number;
  /** How many patterns read each name. */
  readingsOfName: number;
  /** Whether the value of each name takes one step, whatever it is. */
  isOfAnything: boolean;
  /** The most that the problems of one name take: the check ends at the first wrong one. */
  problem: number;
}

const ANYTHING = new Work();

/** A schema that reads what is in a value, or that takes other steps than one. */
function workOf(steps: Partial<Work>): Work {
  return Object.assign(new Work(), steps);
}

/** The most that the problems of one of these schemas take. */
const mostOf = (works: Work[]): number => works.reduce((most, { problem }) => Math.max(most, problem), 0);

/** Counts the work of one compiled schema. */
export class CheckWork {
  constructor(private readonly work: Work) {}

  /**
   * Of a schema in the form that `z.fromJSONSchema` reads.
   *
   * @param definitions - What a `$ref` of the form `#/$defs/name` leads to
   */
  static of(checkable: Json, definitions = (checkable['$defs'] ?? {}) as Json): CheckWork {
    return new WorkReader(definitions).read(checkable);
  }

  /** Of an object whose inputs were compiled one by one. `others` is for the names that are not among them, `required` too. */
  static ofInputs(inputs: ReadonlyMap<string, CheckWork>, required: Iterable<string>, others?: CheckWork): CheckWork {
    const named = new Map([...inputs].map(([name, { work }]) => [name, work]));
    for (const name of required) if (!named.has(name)) named.set(name, others?.work ?? ANYTHING);
    const inner = new InnerWork();
    inner.fields = fieldsOf(named, others?.work ?? ANYTHING);
    return new CheckWork(workOf({ object: STEPS.object + STEPS.absentName * named.size, inner }));
  }

  /**
   * The steps that the check of a value takes at most, for which the value is read once for each schema that reads it. The
   * count ends at `most`.
   */
  countFor(value: unknown, most: number): CountedWork {
    const count = new StepCount(most);
    try {
      count.end(count.value(this.work, value, 0));
      return { steps: count.steps };
    } catch (error) {
      if (error === TOO_WIDE) return { steps: count.steps, tooWide: count.tooWide };
      if (error === TOO_MANY_LEVELS) return { steps: count.steps, hasTooManyLevels: true };
      if (error !== LIMIT_REACHED && error !== UNION_TOO_LARGE) throw error;
      const isForAny = error === UNION_TOO_LARGE ? { isTooMuchForAny: true as const } : {};
      return { steps: count.steps, isTooMuch: true, ...isForAny, heaviest: count.heaviest };
    }
  }
}

export interface WideObject {
  properties: number;
  patterns: number;
  /** The property of the value that it is, or that holds it; undefined for the value itself. */
  within?: string;
}

export interface CountedWork {
  steps: number;
  /** Whether it is more than the limit, where the count ended. */
  isTooMuch?: true;
  /** Whether a union of the schema takes more than the limit for every value in its place. */
  isTooMuchForAny?: true;
  /** Whether the schema reads the value through more levels than the check does. */
  hasTooManyLevels?: true;
  /** An object that no value in its place passes, as its schema declares so many properties. */
  tooWide?: WideObject;
  /** The property of the value that takes the most of it; undefined where none was read. */
  heaviest?: string;
}

const { isArray } = Array;

/** Thrown to end a count. */
const LIMIT_REACHED = new Error('more steps than the limit');
const TOO_MANY_LEVELS = new Error('too many levels');
const TOO_WIDE = new Error('an object with more properties than a check can read');
const UNION_TOO_LARGE = new Error('a union that takes more steps than the limit for any value');

class StepCount {
  steps = 0;
  /** The most that the problems of the names of one object take: the check ends at the first object that has some. */
  private problemsOfNames = 0;
  /** The property of the value itself that takes the most steps, for one of its schemas. */
  heaviest?: string;
  tooWide?: WideObject;
  private mostOfName = 0;
  /** The property of the value itself that is read now. */
  private present?: string;
  /** How many times what the schemas make of a part is put together, for all values around it. */
  private mergesAround = 0;
  /** What the check takes of the call stack where it reads the present part. */
  private levels = 0;

  constructor(private readonly most: number) {}

  /** Counts what a schema does with a value; returns how many branches can hold a problem at the same time. */
  value(work: Work, value: unknown, level: number): number {
    if (work.least > this.most) throw UNION_TOO_LARGE;
    if (typeof value === 'string') {
      this.add(work.text + (work.readings * value.length) / CHARACTERS_OF_STEP);
      if (work.listed > 0 && value.length >= COMPARED_CHARACTERS_OF_STEP) {
        this.add(work.listed / COMPARED_CHARACTERS_OF_STEP);
      }
    } else if (typeof value === 'number') this.add(work.number);
    else if (typeof value !== 'object' || value === null) this.add(work.other);
    else if (isArray(value)) {
      this.add(work.list);
      return work.branches + this.within(work, value, level);
    } else {
      this.add(work.object);
      return work.branches + this.within(work, value, level);
    }
    return work.branches;
  }

  private within({ merges, around, inner }: Work, value: object, level: number): number {
    if (merges > 0) this.merges(merges, value);
    if (!inner) return 0;
    const more = Math.max(0, around - LEVEL_OF_UNION);
    this.mergesAround += merges;
    this.levels += more;
    const held = this.inner(inner, value, level + 1);
    this.levels -= more;
    this.mergesAround -= merges;
    return held;
  }

  private inner(inner: InnerWork, value: object, level: number): number {
    let held = 0;
    if (isArray(value)) {
      if (inner.items) {
        this.enter(inner.items.levels);
        held = this.items(inner.items, value, level);
        this.levels -= inner.items.levels;
      }
    } else if (inner.fields) {
      if (inner.fields.levels > MOST_LEVELS) this.refuseWide(inner.fields);
      this.enter(inner.fields.levels);
      held = this.fields(inner.fields, value as Json, level);
      this.levels -= inner.fields.levels;
    }
    if (inner.each) for (const one of inner.each) held += this.inner(one, value, level);
    return held;
  }

  private refuseWide({ named, patterns = [] }: WorkOfFields): never {
    this.tooWide = { properties: named.size, patterns: patterns.length, within: this.present };
    throw TOO_WIDE;
  }

  private enter(levels: number): void {
    this.levels += levels;
    if (this.levels > MOST_LEVELS) throw TOO_MANY_LEVELS;
  }

  /** Adds what comes at the end of the check, and the most that it held until then. */
  end(held: number): void {
    this.add(this.problemsOfNames + held * STEPS.heldBranch);
  }

  private add(steps: number): void {
    this.steps += steps;
    if (this.steps > this.most) throw LIMIT_REACHED;
  }

  private items({ firsts, rest, contains, isUnique, problem }: WorkOfItems, items: unknown[], level: number): number {
    let most = 0;
    this.add(problem + items.length * rest.limits * (STEPS.problemOfItem + problemAt(level)));
    for (let index = 0; index < items.length; index++) {
      // The check ends at the first wrong item, or goes on without what the others held
      const held = this.value(index < firsts.length ? firsts[index] : rest, items[index], level);
      if (held > most) most = held;
      if (!contains) continue;
      this.add(STEPS.contained + contains.problem);
      const heldByIt = this.value(contains, items[index], level);
      if (heldByIt > most) most = heldByIt;
    }
    let filled = 0;
    for (let index = items.length; index < firsts.length; index++) filled += this.fill(firsts[index]);
    this.add(filled * this.mergesAround * STEPS.itemOfMerge);
    if (isUnique) {
      this.add(items.length * (STEPS.unique + STEPS.partOfUnique));
      this.unique(items);
    }
    return most;
  }

  /** Counts what it takes to write each item as a text, and to compare those that have one hash. */
  private unique(items: unknown[]): void {
    /** How many long texts there are of each length; the length of the others is not known, and counts as the same. */
    const long = new Map<number | undefined, number>();
    for (const item of items) {
      let characters = 0;
      if (typeof item === 'string') {
        characters = item.length;
        this.add(characters / CHARACTERS_OF_STEP);
      } else if (typeof item === 'object' && item !== null) {
        this.parts(item, (parts, ofTexts, isList, part) => {
          let all = ofTexts;
          if (!isList) for (const name in part) all += name.length;
          characters += all + parts * CHARACTERS_OF_PART;
          return parts * STEPS.partOfUnique + all / CHARACTERS_OF_STEP;
        });
      }
      if (characters < LENGTH_OF_ONE_HASH) continue;
      const length = typeof item === 'string' ? characters : undefined;
      const others = long.get(length) ?? 0;
      long.set(length, others + 1);
      this.add(others * (STEPS.pairOfLong + characters / COMPARED_CHARACTERS_OF_STEP));
    }
  }

  private fields(fields: WorkOfFields, object: Json, level: number): number {
    this.add(fields.problem);
    if (fields.merges > 0) this.merges(fields.merges, object);
    this.mergesAround += fields.merges;
    let filled = 0;
    if (fields.defaults) {
      for (const [name, work] of fields.defaults) if (object[name] === undefined) filled += this.fill(work);
    }
    let count = 0;
    if (fields.isOfAnything) {
      for (const _name in object) count++;
      this.add(count * (fields.ofName + ANYTHING.other));
      return 0;
    }
    let most = 0;
    for (const name in object) {
      count++;
      const held =
        level > 1
          ? this.field(fields, name, object[name], level)
          : this.fieldOfValue(fields, name, object[name], level);
      if (held > most) most = held;
    }
    if (fields.names) {
      const problems = count * (STEPS.problemOfName + problemAt(level));
      this.problemsOfNames = Math.max(this.problemsOfNames, problems);
    }
    if (filled > 0) this.add(this.mergesAround * mergeOf(count + filled, false));
    this.mergesAround -= fields.merges;
    return most;
  }

  /** Counts the default of a schema for a missing value; returns how many it fills in. */
  private fill({ ofDefault, mergeOfDefault }: Work): number {
    if (ofDefault === 0) return 0;
    this.add(STEPS.absentDefault + ofDefault + this.mergesAround * mergeOfDefault);
    return 1;
  }

  private field(fields: WorkOfFields, name: string, value: unknown, level: number): number {
    this.add(fields.ofName + (fields.readingsOfName * name.length) / CHARACTERS_OF_STEP);
    let held = this.value(fields.named.get(name) ?? fields.others, value, level);
    if (fields.names) held += this.value(fields.names, name, level);
    if (fields.patterns) for (const pattern of fields.patterns) held += this.value(pattern, value, level);
    return held;
  }

  /** As {@link field}, for a property of the value itself: what it takes is kept for {@link heaviest}. */
  private fieldOfValue(fields: WorkOfFields, name: string, value: unknown, level: number): number {
    const before = this.steps;
    this.present = name;
    try {
      return this.field(fields, name, value, level);
    } finally {
      const steps = this.steps - before;
      if (steps > this.mostOfName) [this.mostOfName, this.heaviest] = [steps, name];
    }
  }

  /** What two schemas make of a value is put together at every level of it, so many times. */
  private merges(times: number, value: object): void {
    this.add(times * STEPS.mergeAround);
    this.parts(value, (parts, _characters, isList) => times * mergeOf(parts, isList));
  }

  /** Adds the steps of each list and object in a value, by how many parts it has and how many characters they have. */
  private parts(
    value: object,
    stepsOf: (parts: number, characters: number, isList: boolean, part: object) => number,
  ): void {
    const open = [value];
    for (let next = open.pop(); next; next = open.pop()) {
      const parts: unknown[] = isArray(next) ? next : Object.values(next);
      let characters = 0;
      for (const part of parts) {
        if (typeof part === 'string') characters += part.length;
        else if (typeof part === 'object' && part !== null) open.push(part);
      }
      this.add(stepsOf(parts.length, characters, isArray(next), next));
    }
  }
}

/** Reads the work of schemas that share their definitions. What a definition takes is counted once. */
export class WorkReader {
  /** By the name of the definition. */
  private readonly known = new Map<string, Work>();
  private readonly open = new Set<string>();
  /** The same for all schemas that read nothing in a value. */
  private readonly ofOneValue = new Map([[Object.values(ANYTHING).join(), ANYTHING]]);
  /** What is in the values of a schema is read after the schema, which can be a part of it. */
  protected readonly next: (() => void)[] = [];

  constructor(private readonly definitions: Json) {}

  read(schema: unknown): CheckWork {
    const work = this.workOf(schema);
    for (let read = this.next.pop(); read; read = this.next.pop()) read();
    return new CheckWork(work);
  }

  protected workOf(schema: unknown): Work {
    if (!isRecord(schema)) return ANYTHING;
    const { $ref: ref, default: own } = schema;
    const work = typeof ref === 'string' ? this.ofDefinition(ref.slice(DEFINITIONS.length)) : this.newWorkOf(schema);
    return this.shared(own === undefined ? work : workOf({ ...work, ...stepsOfDefault(own) }));
  }

  private ofDefinition(name: string): Work {
    let work = this.known.get(name);
    if (work === undefined) {
      // A schema that only leads back to itself takes no value
      if (this.open.has(name)) return ANYTHING;
      this.open.add(name);
      work = this.workOf(this.definitions[name]);
      this.open.delete(name);
      this.known.set(name, work);
    }
    return work;
  }

  private shared(work: Work): Work {
    if (work.inner) return work;
    const key = Object.values(work).join();
    const known = this.ofOneValue.get(key) ?? work;
    this.ofOneValue.set(key, known);
    return known;
  }

  private newWorkOf(schema: Json): Work {
    const { type, anyOf, oneOf, allOf } = schema;
    const sides: Work[] = [];
    if (schema['enum'] !== undefined || schema['const'] !== undefined) {
      sides.push(workOf({ listed: longTextsIn([schema['enum'], schema['const']]) }));
    } else if (Array.isArray(type)) sides.push(unionOf(type.map((one) => this.ofType(one, schema))));
    else if (type !== undefined) sides.push(this.ofType(type, schema));
    for (const branches of [anyOf, oneOf]) {
      if (Array.isArray(branches)) sides.push(unionOf(branches.map((branch) => this.workOf(branch))));
    }
    for (const part of Array.isArray(allOf) ? allOf : []) sides.push(this.workOf(part));
    return allOfThem(sides);
  }

  private ofType(type: unknown, schema: Json): Work {
    switch (type) {
      case 'string': {
        const { format, pattern } = schema;
        const limits = has(schema, ['minLength', 'maxLength', 'pattern', 'format']);
        if (limits === 0) return ANYTHING;
        const ofFirst = /^uri/.test(String(format)) ? STEPS.url : STEPS.limitOfText;
        const readings = Number(format !== undefined) + Number(pattern !== undefined);
        return workOf({ text: ofFirst + limits - 1, readings, limits, problem: STEPS.problemOfBranch });
      }
      case 'number':
      case 'integer': {
        const limits = has(schema, ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']);
        const ofMultiple = schema['multipleOf'] === undefined ? 0 : 1;
        const number = STEPS[type] + limits * STEPS.limitOfNumber + ofMultiple * STEPS.multipleOf;
        return workOf({ number, limits: limits + ofMultiple, problem: limits + ofMultiple });
      }
      case 'array':
        return this.ofList(schema);
      case 'object':
        return this.ofObject(schema);
      default:
        return ANYTHING;
    }
  }

  private ofList(schema: Json): Work {
    const { items, prefixItems, additionalItems, contains, uniqueItems } = schema;
    const places = Array.isArray(prefixItems) ? prefixItems : Array.isArray(items) ? items : [];
    const isUnique = uniqueItems === true;
    const inner = new InnerWork();
    this.next.push(() => {
      const firsts = places.map((place) => this.workOf(place));
      const rest = this.workOf(Array.isArray(items) ? additionalItems : items);
      const problem = mostOf([...firsts, rest]);
      const levels = LEVEL + (contains === undefined ? 0 : LEVEL_OF_CONTAINS);
      inner.items = { levels, firsts, rest, contains: undefined, isUnique, problem };
      if (contains !== undefined) inner.items.contains = this.workOf(contains);
    });
    const guard = contains !== undefined || isUnique ? STEPS.guard : 0;
    const limits = has(schema, ['minItems', 'maxItems']);
    // Each place is read, also where the list has no item for it
    const list = STEPS.list + guard + limits + STEPS.absentPlace * places.length;
    return workOf({ list, limits, inner });
  }

  private ofObject(schema: Json): Work {
    const { properties, required, patternProperties, additionalProperties, propertyNames } = schema;
    const declared = isRecord(properties) ? Object.entries(properties) : [];
    const isNamed = propertyNames !== undefined && propertyNames !== true;
    const ofPatterns = isRecord(patternProperties) ? Object.values(patternProperties) : [];
    const inner = new InnerWork();
    this.next.push(() => {
      const named = new Map(declared.map(([name, property]) => [name, this.workOf(property)]));
      const fields = fieldsOf(named, this.workOf(additionalProperties));
      fields.isOfAnything &&= ofPatterns.length === 0 && !isNamed;
      if (ofPatterns.length > 0) {
        fields.patterns = ofPatterns.map((pattern) => this.workOf(pattern));
        fields.levels = levelsOf(named.size, ofPatterns.length);
        fields.merges = ofPatterns.length - (declared.length === 0 ? 1 : 0);
        fields.ofName += ofPatterns.length * STEPS.patternOfName;
        // A closed object reads them once more, for the names that none of them takes
        fields.readingsOfName = ofPatterns.length * (additionalProperties === false ? 2 : 1);
        fields.problem = Math.max(fields.problem, mostOf(fields.patterns));
      }
      if (isNamed) {
        fields.names = this.workOf(withType(propertyNames));
        fields.ofName += STEPS.schemaOfName + fields.names.problem;
      }
      inner.fields = fields;
    });
    const guard = has(schema, ['propertyNames', 'minProperties', 'maxProperties']) > 0 ? STEPS.guard : 0;
    const names = declared.length + (Array.isArray(required) ? required.length : 0);
    return workOf({
      object: STEPS.object + guard + STEPS.absentName * names,
      // The name that a closed object does not take
      limits: additionalProperties === false ? 1 : 0,
      inner,
    });
  }
}

/**
 * Reads the least that the unions of schemas take for any value. Each schema is read once, however many others try it on
 * the same value, and what is in a value is not read.
 */
export class LeastWorkReader extends WorkReader {
  private readonly works = new Map<unknown, Work>();

  /** @param count - Called for each schema before it is read */
  constructor(
    definitions: Json,
    private readonly count: () => void,
  ) {
    super(definitions);
  }

  leastOf(schema: unknown): number {
    const { least } = this.workOf(schema);
    this.next.length = 0;
    return least;
  }

  protected override workOf(schema: unknown): Work {
    let work = this.works.get(schema);
    if (work === undefined) {
      this.count();
      work = super.workOf(schema);
      this.works.set(schema, work);
    }
    return work;
  }
}

const DEFINITIONS = '#/$defs/';

function fieldsOf(named: Map<string, Work>, others: Work): WorkOfFields {
  const defaults = [...named].filter(([, { ofDefault }]) => ofDefault > 0);
  return {
    levels: levelsOf(named.size),
    named,
    defaults: defaults.length > 0 ? defaults : undefined,
    others,
    patterns: undefined,
    merges: 0,
    names: undefined,
    ofName: 1,
    readingsOfName: 0,
    isOfAnything: others === ANYTHING && [...named.values()].every((work) => work === ANYTHING),
    problem: mostOf([...named.values(), others]),
  };
}

/** The work of a union. A branch that refuses the value names its problems before the next one is tried. */
function unionOf(branches: Work[]): Work {
  if (branches.length < 2) return branches[0] ?? ANYTHING;
  const work = sumOf(
    branches,
    branches.reduce((steps, { problem }) => steps + problem, STEPS.union),
  );
  work.branches += branches.length;
  work.around += LEVEL_OF_UNION;
  work.problem = STEPS.problemsOfUnion + STEPS.problemOfBranch * branches.length;
  // The problem of a union ends the check, unless all but one of its branches are of another type
  work.limits = branches.reduce((most, { limits }) => Math.max(most, limits), 0);
  return withLeast(work);
}

/** The work of schemas that all apply to a value: what they make of it is put together. */
function allOfThem(works: Work[]): Work {
  if (works.length < 2) return works[0] ?? ANYTHING;
  const merges = works.length - 1;
  const work = sumOf(works, merges * STEPS.merge);
  work.around += merges * LEVEL_OF_ALL;
  work.merges += merges;
  return withLeast(work);
}

function withLeast(work: Work): Work {
  const { text, number, list, object, other, branches } = work;
  if (branches > 0) work.least = Math.min(text, number, list, object, other) + branches * STEPS.heldBranch;
  return work;
}

/** The sum of the works of schemas that are tried with one value, and of the steps of those around them. */
function sumOf(works: Work[], around: number): Work {
  const sum = new Work();
  for (const kind of ['text', 'number', 'list', 'object', 'other'] as const) {
    sum[kind] = works.reduce((steps, work) => steps + work[kind], around);
  }
  for (const key of [
    'readings',
    'listed',
    'branches',
    'problem',
    'limits',
    'merges',
    'ofDefault',
    'mergeOfDefault',
  ] as const) {
    sum[key] = works.reduce((total, work) => total + work[key], 0);
  }
  sum.around = works.reduce((most, { around }) => Math.max(most, around), 0);
  const each = works.flatMap(({ inner }) => inner ?? []);
  if (each.length > 0) {
    sum.inner = new InnerWork();
    sum.inner.each = each;
  }
  return sum;
}

/** How many characters the long texts among listed values have. */
function longTextsIn(listed: unknown[]): number {
  let characters = 0;
  for (const value of listed.flat()) {
    if (typeof value === 'string' && value.length >= COMPARED_CHARACTERS_OF_STEP) characters += value.length;
  }
  return characters;
}

/** How many of the keywords a schema has. */
function has(schema: Json, keywords: string[]): number {
  return keywords.filter((keyword) => schema[keyword] !== undefined).length;
}

/** The schema of names, which are texts also where it does not say so. */
function withType(names: unknown): unknown {
  return isRecord(names) && names['type'] === undefined ? { type: 'string', ...names } : names;
}

/** What the levels around a problem add to it. */
function problemAt(level: number): number {
  return level * STEPS.problemOfLevel + level ** 2 * STEPS.problemOfLevels;
}

/** To put two lists, or two objects, with so many parts together, without what is in those. */
function mergeOf(parts: number, isList: boolean): number {
  if (isList) return STEPS.mergeOfList + parts * STEPS.itemOfMerge;
  return STEPS.mergeOfObject + parts * STEPS.nameOfMerge + parts ** 2 / COMPARED_NAMES_OF_STEP;
}

/** What it takes to fill a default in, whose texts can stand in a request then, and to put it together with another. */
function stepsOfDefault(value: unknown): Pick<Work, 'ofDefault' | 'mergeOfDefault'> {
  let ofDefault = 1;
  let mergeOfDefault = STEPS.merge;
  const open = [value];
  while (open.length > 0) {
    const next = open.pop();
    if (typeof next === 'string') ofDefault += next.length / CHARACTERS_OF_STEP;
    if (typeof next !== 'object' || next === null) continue;
    const parts = Object.entries(next);
    ofDefault += parts.length * (isArray(next) ? STEPS.itemOfDefault : STEPS.nameOfDefault);
    mergeOfDefault += mergeOf(parts.length, isArray(next));
    for (const [name, inner] of parts) {
      ofDefault += name.length / CHARACTERS_OF_STEP;
      open.push(inner);
    }
  }
  return { ofDefault, mergeOfDefault };
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
