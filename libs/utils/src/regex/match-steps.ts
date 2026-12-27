/**
 * How long a backtracking matcher takes for a pattern and a text, in steps.
 *
 * The pattern is read as the steps such a matcher takes. Where any text leads to each step in a few ways at most, each
 * character is read a fixed number of times. For any other pattern the steps are counted for each text: first those on
 * every way there is, which a matcher takes before it gives up. Here each step is read once for all ways to it. Where
 * these are too many, those up to the first match are counted: a matcher that finds one stops there.
 */

/** A step of the matcher: it reads one of `chars`, if it has any, then tries each of `next` until one leads to a match. */
interface Step extends Partial<Characters> {
  /** The text decides at `start`, `end` and `assert`. At `maybe`, a loop ends that is not followed exactly. */
  kind: 'read' | 'fork' | 'enter' | 'again' | 'start' | 'end' | 'assert' | 'maybe' | 'accept' | 'fail';
  next: Step[];
  /** Of `assert`: the steps of a lookahead or a lookbehind, which reads other characters than `next`, or them too. */
  beside?: Step;
  /** Whether `beside` reads the text in the other direction. */
  isTurn?: boolean;
  /** Of `enter`: the step `again` of the loop it enters. A round that reads no character ends there. */
  loop?: Step;
  /** Of `enter`: whether the first round can be left out. One that has to be there can read no character. */
  isOptional?: boolean;
  /** What follows here, at the start of the text and elsewhere. */
  readsAtStart?: Reads;
  reads?: Reads;
  /** The number of ways to this step, for the character that is read and for the one after it. */
  ways: number;
  nextWays: number;
  /** Of a step that something is read before: what follows from the last three places that were tried. */
  tried?: Tried[];
}

/** The characters an atom of the pattern takes, as a set of {@link COMPARED}. */
interface Characters {
  chars: bigint;
  /** Tells those that `chars` takes for one. Without it, all of them are read. */
  reader?: RegExp;
}

/** What a matcher finds from a step on: whether it is sure to match, and the steps it takes to know. */
interface Tried {
  isMatch: boolean;
  steps: number;
}

/** A part of the pattern, as the steps before `next`, and how many characters it reads at least and at most. */
interface Part {
  build(next: Step): Step;
  least: number;
  most: number;
}

/** What follows a step up to the next characters. */
interface Reads {
  /** The steps that read them, one for each way to them. */
  steps: Step[];
  /** The assertions that read the text in the other direction from here. */
  turns: Step[];
  /** How many steps there are on all ways. */
  visited: number;
  /** Whether the pattern can end here for sure. */
  accepts: boolean;
  /** Where each character leads to, by its index in {@link COMPARED}. */
  after: (Step[] | undefined)[];
}

class NotReadError extends Error {}

/** Takes a text that a group took before, or a character by its octal number: any text, as far as the steps go. */
const ANY_TEXT = /\\(?:[1-9]\d*|0\d+|k<[^>]*>)/y;
const ESCAPE = /\\(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[a-zA-Z]|0|[^\dc])/y;
const CHARACTER = /[\s\S]/y;
/** With the `u` flag, one atom takes a whole Unicode character. */
const UNICODE_ESCAPE = /\\(?:[pP]\{[^}]*\}|u\{[\da-fA-F]+\}|u[dD][89abAB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2})/y;
const UNICODE_CHARACTER = /[\s\S]/uy;
const CLASS = /\[(?:\\[\s\S]|[^\\\]])*\]/y;
const GROUP = /\((?:\?(?:[ims-]*:|([=!])|<([=!])|<[^=!>][^>]*>))?(?!\?)/y;
/** A group that changes flags. */
const MODIFIERS = /\(\?[ims-]+:/;
const QUANTIFIER = /(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})(\??)/y;
/** An atom that takes no character outside ASCII, except spaces. */
const ASCII_OR_SPACE =
  /^(?:\\[dwstnrfv0]|\\[^\w\s]|\[(?!\^)(?:\\[dwstnrfv0]|\\[^\w\s]|[^\\\]\x80-\uffff])*\]|[^\\[.\x80-\uffff])$/;

/**
 * The characters two sets are compared by: ASCII, the two others that `iu` reads as ASCII letters, the spaces beyond it,
 * some letters, and one bit for all others.
 */
const COMPARED = [
  ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)),
  ...'\u017f\u212a',
  ...'\u00c9\u00e9\u0416\u0436\u05d0\u0663\u20ac\u4e2d',
  ...'\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
];
const OTHERS = 1n << BigInt(COMPARED.length);
const EVERY_CHARACTER = (OTHERS << 1n) - 1n;
const INDEX_OF = new Map(COMPARED.map((char, index) => [char.charCodeAt(0), index]));
const indexOf = (code: number): number => (code < 128 ? code : (INDEX_OF.get(code) ?? COMPARED.length));
const takes = ({ chars = 0n }: Step, index: number): boolean => Boolean((chars >> BigInt(index)) & 1n);

/** How often a loop is followed exactly. More often, it is read as one without an end, which has more ways. */
const LINEAR_COPIES = 8;
const COUNTED_COPIES = [64, 8, 0];
const MAX_FIXED_COPIES = 64;
/** The size of a pattern: its steps, those on all ways from each one to the next characters, and its groups in groups. */
const MAX_STEPS = 50_000;
const MAX_WORK = 100_000;
const MAX_DEPTH = 200;
/** The most ways that can be open for one character: how often linear matching reads it at most. */
const MAX_LINEAR_WAYS = 16;
/** What it can take to show that, for a pattern and for each of its characters: usual patterns take 7 for a character. */
const LINEAR_WORK = 1_000;
const LINEAR_WORK_FOR_CHARACTER = 20;
/** The most for one pattern, and for all patterns of a schema. */
const MAX_LINEAR_WORK = 20_000;
const MAX_LINEAR_WORK_OF_SCHEMA = 2_000_000;
/** What it takes to know which characters an atom takes, as steps of the pattern: only once for the same atoms. */
const STEPS_FOR_ATOM = 10;
/** What it takes to read a pattern, as steps of the matcher: for each of its steps, and each one on the ways between. */
const STEPS_TO_READ = 100;
/** What it takes to count, as steps of the matcher: for each step that is open at a character, and for each turn. */
const STEPS_TO_COUNT = 20;
const STEPS_TO_TURN = 100;
/** The same for each step that is tried to find the first match, and how deep one can be in the steps before a character. */
const STEPS_TO_TRY = 25;
const MAX_TRIED_DEPTH = 1_000;
/** The first match is looked for where all ways take so many times the steps that it took to count them. */
const WORK_FOR_MATCH = 10;
/** V8 interprets a pattern the first time, at a tenth of the speed, unless the text has a thousand characters. */
const SHORT_TEXT_LENGTH = 1_000;
const STEPS_FOR_FIRST_TEXT = 10;
/** How many steps a pattern keeps by the character that leads to them, and how many all patterns do. */
const MAX_FOUND = 200_000;
/** The size of all patterns that are kept, and how many characters they have. */
const MAX_KEPT = 200_000;
const MAX_KEPT_LENGTH = 2_000_000;

/** All but `v`, whose classes this can't read. `g`, `y` and `d` don't change the steps. */
const KNOWN_FLAGS = /^[dgimsuy]*$/;

/** Schemas repeat their patterns, and a document is read more than once. */
const proofs = new Map<string, LinearProof>();
const MAX_KNOWN = 1_000;
/** A longer pattern is not kept, but read again. */
export const MAX_KNOWN_LENGTH = 10_000;
const MAX_SAMPLES = 8;

/** The patterns that were read, until they are too many or too big: then all of them have to be read again. */
class KeptPatterns {
  private readonly patterns = new Map<string, ReadPattern>();
  private size = 0;
  private length = 0;

  get(key: string): ReadPattern | undefined {
    return this.patterns.get(key);
  }

  add(key: string, read: ReadPattern): void {
    const size = read.counter?.size ?? 0;
    this.size += size;
    this.length += key.length;
    if (this.size > MAX_KEPT || this.length > MAX_KEPT_LENGTH || this.patterns.size >= MAX_KNOWN) {
      this.patterns.clear();
      this.size = size;
      this.length = key.length;
    }
    this.patterns.set(key, read);
  }

  /** Drops what was found by character with any pattern: that is little work to find again. */
  forgetFound(): void {
    for (const { counter } of this.patterns.values()) counter?.forgetFound();
  }
}

const kept = new KeptPatterns();
let foundByAll = 0;

/** Whether it is shown that the time to match a pattern grows in proportion to the text, and what it took to know. */
interface LinearProof {
  isLinear: boolean;
  work: number;
}

/** Whether it is shown that the time to match `pattern` grows in proportion to the text. */
export const isShownLinear = (pattern: RegExp): boolean => proofOf(pattern).isLinear;

/**
 * {@link isShownLinear} for the patterns of one schema. Where they take more than {@link MAX_LINEAR_WORK_OF_SCHEMA},
 * nothing is shown of the others. A pattern that is known takes as much as a new one: the same schema has the same answers.
 */
export class LinearPatterns {
  private work = 0;

  has(pattern: RegExp): boolean {
    if (this.work > MAX_LINEAR_WORK_OF_SCHEMA) return false;
    const { isLinear, work } = proofOf(pattern);
    this.work += work;
    return isLinear;
  }
}

function proofOf(pattern: RegExp): LinearProof {
  return remember(proofs, pattern, () => {
    const maxWork = Math.min(LINEAR_WORK + LINEAR_WORK_FOR_CHARACTER * pattern.source.length, MAX_LINEAR_WORK);
    const proof = unlessNotRead(() => {
      const reader = new PatternReader(pattern, LINEAR_COPIES, maxWork);
      const start = reader.read();
      if (reader.hasLongTurns) return { isLinear: false, work: reader.work };
      const linear = new LinearReader(start, maxWork);
      return { isLinear: linear.isLinear(), work: reader.work + linear.work };
    });
    return proof ?? { isLinear: false, work: maxWork };
  });
}

/** How often a text is matched, and the most steps that a short text took with the same pattern before. */
export interface Matching {
  times: number;
  slowest: number;
}

/** What a text costs: the steps of a matcher, and those it takes to count them here. */
export interface MatchCost {
  cost: number;
  /** {@link Matching.slowest} for the next text. */
  slowest: number;
}

const ONCE: Matching = { times: 1, slowest: 0 };

/** The cost is Infinity where it is more than `limit`, or where the pattern is too big to count. */
export function matchStepsOf(pattern: RegExp, text: string, limit: number, matching = ONCE): MatchCost {
  const price = priceOf(text.length, matching);
  const { steps, work } = readPattern(pattern).counter?.count(text, limit, price) ?? { steps: Infinity, work: 0 };
  const cost = costOf(steps, price) + work;
  if (cost > limit) return { cost: Infinity, slowest: Infinity };
  return { cost, slowest: price.first > 0 ? Math.max(steps, matching.slowest) : matching.slowest };
}

/** What a step of the matcher costs: any text can be the first one, so the slowest of the short ones counts as that. */
interface Price extends Matching {
  /** The steps that each one above `slowest` takes besides. */
  first: number;
}

function priceOf(length: number, matching: Matching): Price {
  return { ...matching, first: length <= SHORT_TEXT_LENGTH ? STEPS_FOR_FIRST_TEXT - 1 : 0 };
}

const costOf = (steps: number, { times, slowest, first }: Price): number =>
  steps * times + (first > 0 && steps > slowest ? (steps - slowest) * first : 0);

/**
 * Whether a text of `length` characters that repeats one or two can take more than `limit` steps, with no match, and what
 * it took to find that, as steps of the matcher.
 */
export function tryRepeatedTexts(pattern: RegExp, length: number, limit: number): { isSlow: boolean; steps: number } {
  const { counter, work } = readPattern(pattern);
  let steps = work * STEPS_TO_READ;
  if (!counter) return { isSlow: true, steps };
  const price = priceOf(length, ONCE);
  const isSlow = counter.samples.some((sample) => {
    const counted = counter.countAll(sample.repeat(length / sample.length), limit, price);
    steps += counted.work;
    return counted.steps === Infinity;
  });
  return { isSlow, steps };
}

/** A pattern that was read to count its steps, and what that took; no counter where the pattern is too big. */
interface ReadPattern {
  counter?: StepCounter;
  work: number;
}

/**
 * What it takes to read the patterns of one value, as steps of the matcher. A pattern is read again where so many others
 * come between that it is not kept. What was read before the value does not count: the same value takes the same steps.
 */
export class PatternReads {
  private readonly kept = new KeptPatterns();

  stepsToRead(pattern: RegExp): number {
    const key = String(pattern);
    if (this.kept.get(key)) return 0;
    const read = readPattern(pattern);
    this.kept.add(key, read);
    return read.work * STEPS_TO_READ;
  }
}

function readPattern(pattern: RegExp): ReadPattern {
  const key = String(pattern);
  const known = kept.get(key);
  if (known) return known;
  const read: ReadPattern = { work: 0 };
  for (const copies of COUNTED_COPIES) {
    read.counter = unlessNotRead(() => new StepCounter(pattern, copies));
    read.work += read.counter?.size ?? MAX_STEPS + MAX_WORK;
    if (read.counter) break;
  }
  kept.add(key, read);
  return read;
}

function remember<Value>(known: Map<string, Value>, pattern: RegExp, read: () => Value): Value {
  if (pattern.source.length > MAX_KNOWN_LENGTH) return read();
  const key = String(pattern);
  if (known.has(key)) return known.get(key) as Value;
  const value = read();
  if (known.size >= MAX_KNOWN) known.clear();
  known.set(key, value);
  return value;
}

function unlessNotRead<Read>(read: () => Read): Read | undefined {
  try {
    return read();
  } catch (error) {
    if (error instanceof NotReadError) return undefined;
    throw error;
  }
}

const NOTHING_READ = { least: 0, most: 0 };

class PatternReader {
  private at = 0;
  size = 0;
  private parts = 0;
  private depth = 0;
  private isBackwards = false;
  private readonly source: string;
  /** The flags to read an atom with: all it can have, in a pattern that changes them. */
  private readonly flags: string[];
  private readonly isUnicode: boolean;
  /** Read as if `^` could be anywhere. */
  readonly isMultiline: boolean;
  readonly hasModifiers: boolean;
  private readonly known = new Map<string, Characters>();
  /** Whether it has a lookbehind, and whether one that is more than a look at one character. */
  hasTurns = false;
  hasLongTurns = false;

  constructor(
    { source, flags }: RegExp,
    private readonly maxCopies: number,
    private readonly maxSize: number,
  ) {
    if (!KNOWN_FLAGS.test(flags)) throw new NotReadError();
    this.source = source;
    this.isUnicode = flags.includes('u');
    this.hasModifiers = MODIFIERS.test(source);
    this.isMultiline = this.hasModifiers || flags.includes('m');
    const unicode = this.isUnicode ? 'u' : '';
    this.flags = this.hasModifiers ? [`s${unicode}`, `is${unicode}`] : [flags.replace(/[dgmy]/g, '')];
  }

  /** What it took to read the pattern, in steps of it. */
  get work(): number {
    return this.size + STEPS_FOR_ATOM * this.known.size;
  }

  /** The first step: the pattern at the start of the text, or after any characters. */
  read(): Step {
    const pattern = this.alternatives();
    if (this.at < this.source.length) throw new NotReadError();
    const skip = this.step('read');
    const first = this.step('fork', pattern.build(this.step('accept')), skip);
    skip.chars = EVERY_CHARACTER;
    skip.next.push(first);
    return first;
  }

  /** A character of each set that the pattern takes, and each two that follow each other in it. */
  samples(): string[] {
    const firstOf = (chars: bigint) => COMPARED.find((_, index) => (chars >> BigInt(index)) & 1n) ?? '';
    const chars = [...new Set([...this.known.values()].map((it) => firstOf(it.chars)))].filter(Boolean);
    const first = chars.slice(0, MAX_SAMPLES);
    return [...first, ...first.slice(1).map((char, index) => first[index] + char)];
  }

  private step(kind: Step['kind'], ...next: Step[]): Step {
    this.count();
    return { kind, next, ways: 0, nextWays: 0 };
  }

  private count(): void {
    if (++this.size > this.maxSize) throw new NotReadError();
  }

  private take(token: RegExp): RegExpExecArray | null {
    token.lastIndex = this.at;
    const found = token.exec(this.source);
    if (found) this.at += found[0].length;
    return found;
  }

  private alternatives(): Part {
    if (++this.depth > MAX_DEPTH) throw new NotReadError();
    const options = [this.sequence()];
    while (this.source[this.at] === '|') {
      this.at++;
      options.push(this.sequence());
    }
    this.depth--;
    if (options.length === 1) return options[0];
    return {
      least: options.reduce((least, option) => Math.min(least, option.least), Infinity),
      most: options.reduce((most, option) => Math.max(most, option.most), 0),
      build: (next) => {
        const fork = this.step('fork');
        for (const option of options) fork.next.push(option.build(next));
        return fork;
      },
    };
  }

  private sequence(): Part {
    const parts: Part[] = [];
    while (this.at < this.source.length && !'|)'.includes(this.source[this.at])) parts.push(this.repeated(this.part()));
    if (parts.length === 0) return this.nothing();
    if (this.isBackwards) parts.reverse();
    return {
      least: parts.reduce((sum, { least }) => sum + least, 0),
      most: parts.reduce((sum, { most }) => sum + most, 0),
      build: (next) => parts.reduceRight((rest, part) => part.build(rest), next),
    };
  }

  /** An empty alternative, or a part with `{0}`. It has no step of its own, but counts as one. */
  private nothing(): Part {
    const build = (next: Step) => {
      this.count();
      return next;
    };
    return { ...NOTHING_READ, build };
  }

  private part(): Part {
    // Each is a step at least, so a pattern with more of them is left before they are all kept
    if (++this.parts > this.maxSize) throw new NotReadError();
    const char = this.source[this.at];
    if (char === '(') return this.group();
    if (char === '^' || char === '$') {
      this.at++;
      const kind = char === '$' ? 'end' : this.isMultiline ? 'assert' : 'start';
      return { ...NOTHING_READ, build: (next) => this.step(kind, next) };
    }
    if (/^\\b/i.test(this.source.slice(this.at, this.at + 2))) {
      this.at += 2;
      return { ...NOTHING_READ, build: (next) => this.step('assert', next) };
    }
    if (this.take(ANY_TEXT)) {
      // It can also fail, whatever it reads
      const any = this.reads({ chars: EVERY_CHARACTER });
      const build = (next: Step) => this.loop(any, { canBeSkipped: true }, this.step('assert', next));
      return { least: 0, most: Infinity, build };
    }
    return this.reads(this.charactersOf(this.atom(char)));
  }

  private reads(characters: Characters): Part {
    return { least: 1, most: 1, build: (next) => Object.assign(this.step('read', next), characters) };
  }

  private atom(char: string): string {
    const found =
      char === '['
        ? this.take(CLASS)
        : char === '\\'
          ? (this.isUnicode && this.take(UNICODE_ESCAPE)) || this.take(ESCAPE)
          : this.take(this.isUnicode ? UNICODE_CHARACTER : CHARACTER);
    if (!found) throw new NotReadError();
    return found[0];
  }

  private group(): Part {
    const open = this.take(GROUP);
    if (!open) throw new NotReadError();
    const [, ahead, behind] = open;
    const wasBackwards = this.isBackwards;
    if (ahead || behind) this.isBackwards = Boolean(behind);
    const part = this.alternatives();
    const isTurn = this.isBackwards !== wasBackwards;
    this.isBackwards = wasBackwards;
    if (this.source[this.at++] !== ')') throw new NotReadError();
    // To enter a group is a step of its own
    if (!ahead && !behind) return { ...part, build: (next) => this.step('fork', part.build(next)) };
    if (behind) this.hasTurns = true;
    // One character is read at once, whatever the direction
    if (behind ? part.most > 1 : isTurn) this.hasLongTurns = true;
    const build = (next: Step) =>
      Object.assign(this.step('assert', next), { beside: part.build(this.step('fail')), isTurn });
    return { ...NOTHING_READ, build };
  }

  private repeated(part: Part): Part {
    const found = this.take(QUANTIFIER);
    if (!found) return part;
    const [, sign, least, isRange, most, lazy] = found;
    const isLazy = lazy !== '';
    const min = sign ? Number(sign === '+') : Number(least);
    const max = sign ? (sign === '?' ? 1 : Infinity) : isRange ? Number(most || Infinity) : min;
    if (max === 0) return this.nothing();
    const read = { least: part.least * min, most: part.most === 0 ? 0 : part.most * max };
    const isFixed = min === max && part.least === part.most && this.maxCopies > 0;
    const maxCopies = isFixed ? MAX_FIXED_COPIES : this.maxCopies;
    if (max <= maxCopies) return { ...read, build: (next) => this.copies(part, min, max, isLazy, next) };
    // Of a part that can be empty, `(a?){30}`, each copy has its own ways: 2^30 of them take 15 characters
    const before = Math.max(part.least === 0 ? min - 1 : Math.min(min - 1, maxCopies), 0);
    const isExact = max === Infinity && before >= min - 1;
    const loop = (next: Step) =>
      this.loop(part, { canBeSkipped: min === 0, isLazy }, isExact ? next : this.step('maybe', next));
    return { ...read, build: (next) => this.copies(part, before, before, isLazy, loop(next)) };
  }

  private copies(part: Part, min: number, max: number, isLazy: boolean, next: Step): Step {
    let first = next;
    for (let count = max; count > min; count--) {
      const again = this.step('again', first);
      const body = part.build(again);
      first = this.enter(again, true, ...(isLazy ? [next, body] : [body, next]));
    }
    for (let count = min; count > 0; count--) first = part.build(first);
    return first;
  }

  /** One or more of `part`, or none too where it `canBeSkipped`. */
  private loop(part: Part, { canBeSkipped = false, isLazy = false }, next: Step): Step {
    const again = this.step('again');
    const body = part.build(again);
    again.next.push(...(isLazy ? [next, body] : [body, next]));
    return canBeSkipped ? this.enter(again, true, ...again.next) : this.enter(again, false, body);
  }

  private enter(loop: Step, isOptional: boolean, ...next: Step[]): Step {
    return Object.assign(this.step('enter', ...next), { loop, isOptional });
  }

  /** The characters one atom of the pattern takes, as `RegExp` reads it. */
  private charactersOf(atom: string): Characters {
    let found = this.known.get(atom);
    if (!found) {
      const readers = this.flags.map((flags) => new RegExp(`^(?:${atom})$`, flags));
      let chars = ASCII_OR_SPACE.test(atom) ? 0n : OTHERS;
      // A character that means itself is no other one, unless case is ignored
      const isItself = atom.length === 1 && atom !== '.' && !this.flags.some((flags) => flags.includes('i'));
      COMPARED.forEach((char, index) => {
        const isTaken = isItself ? char === atom : readers.some((reader) => reader.test(char));
        if (isTaken) chars |= 1n << BigInt(index);
      });
      found = { chars, reader: readers[0] };
      this.known.set(atom, found);
    }
    return found;
  }
}

/** What follows `first` up to the next characters, on at most `maxVisited` steps. */
function readsFrom(first: Step, isAtStart: boolean, maxVisited: number): Reads {
  const reads: Reads = { steps: [], turns: [], visited: 0, accepts: false, after: [] };
  /** The loops whose round began on the way here, without a character read since. */
  const begun = new Set<Step>();
  /** The steps to visit, and whether the text decides nothing on the way there; or what to undo on the way back. */
  const open: (Visit | (() => void))[] = [{ step: first, isSure: true }];
  for (let at = open.pop(); at; at = open.pop()) {
    if (typeof at === 'function') {
      at();
      continue;
    }
    const { step, isSure } = at;
    const { kind, beside } = step;
    if (++reads.visited > maxVisited) throw new NotReadError();
    if (kind === 'read') reads.steps.push(step);
    else if (kind === 'accept') reads.accepts ||= isSure;
    if (kind === 'read' || (kind === 'start' && !isAtStart) || (kind === 'again' && begun.has(step))) continue;
    const leave = beginRound(step, begun);
    if (leave) open.push(leave);
    const isDecided = kind === 'end' || kind === 'assert';
    for (const next of step.next) open.push({ step: next, isSure: isSure && !isDecided });
    if (beside && step.isTurn) reads.turns.push(beside);
    else if (beside) open.push({ step: beside, isSure: false });
  }
  return reads;
}

interface Visit {
  step: Step;
  isSure: boolean;
}

/**
 * Notes that a round of a loop begins at `step`, if one does, and returns how to undo that. The first round of a loop
 * without `isOptional` can read no character, so it isn't noted, and what was noted of the loop before is gone.
 */
function beginRound(step: Step, begun: Set<Step>): (() => void) | undefined {
  const loop = step.kind === 'again' ? step : step.loop;
  if (!loop) return undefined;
  const isBegun = step.kind === 'again' || step.isOptional === true;
  if (isBegun === begun.has(loop)) return undefined;
  if (isBegun) begun.add(loop);
  else begun.delete(loop);
  return () => void (isBegun ? begun.delete(loop) : begun.add(loop));
}

/** Follows the steps of one pattern for every text at once. */
class LinearReader {
  work = 0;
  private readonly first: Step[];
  /** Every step that reads, by its number. */
  private readonly ids = new Map<Step, number>();
  /** The steps from which the pattern can still fail: from any other the match is found, whatever text follows. */
  private readonly undecided: Set<Step>;

  constructor(
    start: Step,
    private readonly maxWork: number,
  ) {
    this.first = this.readsOf(start, true).steps;
    const all = new Set(this.first);
    for (const read of all) this.readsOf(read.next[0]).steps.forEach((next) => all.add(next));
    all.forEach((read) => this.ids.set(read, this.ids.size));
    this.undecided = new Set([...all].filter((read) => !this.readsOf(read.next[0]).accepts));
    for (let size = -1; size !== this.undecided.size;) {
      size = this.undecided.size;
      for (const read of all) {
        this.count();
        if (this.readsOf(read.next[0]).steps.some((next) => this.undecided.has(next))) this.undecided.add(read);
      }
    }
  }

  private count(work = 1): void {
    this.work += work;
    if (this.work > this.maxWork) throw new NotReadError();
  }

  private readsOf(step: Step, isAtStart = false): Reads {
    if (isAtStart) return readsFrom(step, true, this.maxWork);
    if (!step.reads) {
      step.reads = readsFrom(step, false, this.maxWork);
      this.count(step.reads.visited);
    }
    return step.reads;
  }

  /** The steps that read after `read`, one for each way to them, while the pattern can still fail. */
  private after(read: Step): Step[] {
    return this.undecided.has(read) ? this.readsOf(read.next[0]).steps : [];
  }

  /**
   * Follows every two steps that the same text leads to. Where a text leads on to one step in two ways, that does not say
   * how many ways there can be.
   */
  isLinear(): boolean {
    let isMerging = false;
    const openWith = new Map<Step, Set<Step>>();
    for (const from of [undefined, ...this.ids.keys()]) {
      const pairs: [Step, Step][] = [];
      const add = (one: Step, other: Step) => {
        this.count();
        pairs.push([one, other]);
      };
      const open = from ? this.after(from) : this.first;
      if (open.length > MAX_LINEAR_WAYS) return false;
      open.forEach((one, index) => open.slice(index + 1).forEach((other) => add(one, other)));
      const seen = new Set<number>();
      for (const [one, other] of pairs) {
        if (one === other) {
          isMerging = true;
          continue;
        }
        const id = (this.ids.get(one) ?? 0) * this.ids.size + (this.ids.get(other) ?? 0);
        if (seen.has(id)) continue;
        seen.add(id);
        for (const [step, partner] of [
          [one, other],
          [other, one],
        ]) {
          openWith.set(step, (openWith.get(step) ?? new Set()).add(partner));
        }
        if (!((one.chars ?? 0n) & (other.chars ?? 0n))) continue;
        for (const next of this.after(one)) for (const beside of this.after(other)) add(next, beside);
      }
    }
    return isMerging ? this.hasFewWays() : hasFewPartners(openWith);
  }

  /** Whether there is no text that leaves more ways open. */
  private hasFewWays(): boolean {
    const seen = new Set<string>();
    const open = [countOf(this.first.map((step) => [step, 1]))];
    for (const ways of open) {
      const key = [...ways]
        .map(([step, count]) => `${this.ids.get(step)}:${count}`)
        .sort()
        .join();
      if (seen.has(key)) continue;
      seen.add(key);
      const count = [...ways.values()].reduce((sum, there) => sum + there, 0);
      if (count > MAX_LINEAR_WAYS) return false;
      for (const chars of this.setsOf([...ways.keys()])) {
        const next: [Step, number][] = [];
        for (const [step, there] of ways) {
          if (!((step.chars ?? 0n) & chars)) continue;
          for (const after of this.after(step)) {
            this.count();
            next.push([after, there]);
          }
        }
        open.push(countOf(next));
      }
    }
    return true;
  }

  /** The characters as the sets that the same ones of `steps` read. */
  private setsOf(steps: Step[]): bigint[] {
    let sets = [EVERY_CHARACTER];
    for (const { chars = 0n } of steps) {
      this.count();
      sets = sets.flatMap((set) => [set & chars, set & ~chars]).filter((set) => set !== 0n);
    }
    return sets;
  }
}

/** The steps, each with the number of ways to it. */
function countOf(ways: [Step, number][]): Map<Step, number> {
  const counts = new Map<Step, number>();
  for (const [step, count] of ways) counts.set(step, (counts.get(step) ?? 0) + count);
  return counts;
}

/** Whether no more than {@link MAX_LINEAR_WAYS} steps are open for one character, from which can be open beside which. */
function hasFewPartners(openWith: Map<Step, Set<Step>>): boolean {
  // Those open together all stay until the first of them goes, which then has all others beside it
  const rest = [...openWith.keys()];
  for (const step of rest) {
    const partners = openWith.get(step);
    if (!partners || partners.size >= MAX_LINEAR_WAYS) continue;
    openWith.delete(step);
    for (const partner of partners) {
      openWith.get(partner)?.delete(step);
      rest.push(partner);
    }
  }
  return openWith.size === 0;
}

/** Where the matcher reads on in the other direction. */
interface Turn {
  step: Step;
  index: number;
  ways: number;
}

/** The steps of a matcher, Infinity where they and the `work` it took to count them cost more than the limit. */
interface Counted {
  steps: number;
  work: number;
}

/** Counts the steps of a matcher for one text at a time. */
class StepCounter {
  private readonly start: Step;
  /** The steps that something is read before, and the first one. */
  private readonly heads: Step[];
  private readonly isUnicode: boolean;
  private readonly isMultiline: boolean;
  /** Whether the steps to the first match can be counted: not where the text is also read in the other direction. */
  private readonly canStop: boolean;
  /** Texts to repeat: see {@link PatternReader.samples}. */
  readonly samples: string[];
  /** Its steps, and those on all ways between the characters. */
  readonly size: number;
  private found = 0;

  constructor(pattern: RegExp, maxCopies: number) {
    const reader = new PatternReader(pattern, maxCopies, MAX_STEPS);
    this.start = reader.read();
    this.isUnicode = pattern.flags.includes('u');
    this.isMultiline = reader.isMultiline;
    this.canStop = !reader.hasTurns && !reader.hasModifiers;
    this.samples = reader.samples();
    let work = 0;
    const readsOf = (step: Step, isAtStart: boolean): Reads => {
      const reads = readsFrom(step, isAtStart, MAX_WORK - work);
      work += reads.visited;
      return reads;
    };
    const all = new Set([this.start]);
    for (const step of all) {
      step.reads = readsOf(step, false);
      // With a turn, any step can be reached at the start of the text
      step.readsAtStart = step === this.start || reader.hasTurns ? readsOf(step, true) : step.reads;
      for (const { steps, turns } of [step.reads, step.readsAtStart]) {
        steps.forEach((read) => all.add(read.next[0]));
        turns.forEach((turn) => all.add(turn));
      }
    }
    this.heads = [...all];
    this.size = work + reader.work;
  }

  /** The steps up to the first match, or on every way where there may be none, or where that is little anyway. */
  count(text: string, limit: number, price: Price): Counted {
    const all = this.countAll(text, limit, price);
    const cost = costOf(all.steps, price);
    if (!this.canStop || cost <= all.work * WORK_FOR_MATCH) return all;
    const first = this.countToMatch(text, Math.min(limit, cost) - all.work, price);
    return { steps: Math.min(all.steps, first.steps), work: all.work + first.work };
  }

  /** The steps on every way. */
  countAll(text: string, limit: number, price: Price): Counted {
    let steps = 0;
    let work = 0;
    let turns: Turn[] = [{ step: this.start, index: 0, ways: 1 }];
    for (let isBackwards = false; turns.length > 0; isBackwards = !isBackwards) {
      const starts = turns;
      turns = [];
      let open: Step[] = [];
      let index = 0;
      while (open.length > 0 || starts.length > 0) {
        if (open.length === 0) index = starts[starts.length - 1].index;
        for (let start = starts.at(-1); start?.index === index; start = starts.at(-1)) {
          reach(open, start.step, start.ways);
          starts.pop();
        }
        for (const step of open) {
          step.ways = step.nextWays;
          step.nextWays = 0;
        }
        const code = this.codeAt(text, index, isBackwards);
        const next: Step[] = [];
        for (const { ways, reads, readsAtStart } of open) {
          const here = (index === 0 ? readsAtStart : reads) as Reads;
          const toCount = STEPS_TO_COUNT + here.turns.length * STEPS_TO_TURN;
          work += toCount;
          steps += ways * here.visited;
          if (costOf(steps, price) + work > limit) break;
          for (const step of here.turns) turns.push({ step, index, ways });
          if (code !== undefined) for (const step of this.after(here, indexOf(code))) reach(next, step, ways);
        }
        open = next;
        if (costOf(steps, price) + work > limit) {
          for (const step of open) step.nextWays = 0;
          return { steps: Infinity, work };
        }
        index += (isBackwards ? -1 : 1) * ((code ?? 0) > 0xffff ? 2 : 1);
      }
    }
    return { steps, work };
  }

  /**
   * Tries the steps in the order of a matcher, from the end of the text to its start: what follows a character is known
   * then. Where this can't tell whether a step leads to a match, the steps count that are tried if it does not.
   */
  private countToMatch(text: string, limit: number, price: Price): Counted {
    let work = 0;
    let steps = 0;
    const begun = new Set<Step>();
    const triedFrom = (step: Step, index: number, depth: number): boolean => {
      steps++;
      work += STEPS_TO_TRY;
      if (work > limit || depth > MAX_TRIED_DEPTH) throw new NotReadError();
      const { kind, beside } = step;
      if (kind === 'accept') return true;
      if (kind === 'fail' || (kind === 'start' && index > 0)) return false;
      if (kind === 'end' && index < text.length && !this.isMultiline) return false;
      if (kind === 'read') {
        const code = this.codeAt(text, index, false);
        if (code === undefined || !this.isTaken(step, code)) return false;
        const after = step.next[0].tried?.[(index + (code > 0xffff ? 2 : 1)) % 3] as Tried;
        steps += after.steps;
        return after.isMatch;
      }
      if (kind === 'again' && begun.has(step)) return false;
      const leave = beginRound(step, begun);
      if (beside) triedFrom(beside, index, depth + 1);
      const isMatch = step.next.some((next) => triedFrom(next, index, depth + 1));
      leave?.();
      return isMatch && kind !== 'assert' && kind !== 'maybe' && !(kind === 'end' && index < text.length);
    };
    const found = unlessNotRead(() => {
      for (const head of this.heads) head.tried = [];
      for (let index = text.length; index >= 0; index--) {
        for (const head of index > 0 ? this.heads : [this.start]) {
          steps = 0;
          const isMatch = triedFrom(head, index, 0);
          (head.tried as Tried[])[index % 3] = { isMatch, steps };
        }
      }
      return steps;
    });
    return { steps: found !== undefined && costOf(found, price) + work <= limit ? found : Infinity, work };
  }

  /** Whether a step reads this character. */
  private isTaken(step: Step, code: number): boolean {
    const index = indexOf(code);
    if (!takes(step, index)) return false;
    return index < COMPARED.length || !step.reader || step.reader.test(String.fromCodePoint(code));
  }

  /** The character that is read from `index` on, or before it. */
  private codeAt(text: string, index: number, isBackwards: boolean): number | undefined {
    if (!isBackwards)
      return this.isUnicode ? text.codePointAt(index) : index < text.length ? text.charCodeAt(index) : undefined;
    if (index === 0) return undefined;
    const pair = this.isUnicode && index > 1 ? (text.codePointAt(index - 2) ?? 0) : 0;
    return pair > 0xffff ? pair : text.charCodeAt(index - 1);
  }

  /** The steps behind those that read this character. */
  private after(reads: Reads, char: number): Step[] {
    const known = reads.after[char];
    if (known) return known;
    const after = reads.steps.filter((step) => takes(step, char)).map(({ next }) => next[0]);
    if (this.found < MAX_FOUND) {
      if (foundByAll > MAX_FOUND) {
        kept.forgetFound();
        foundByAll = 0;
      }
      this.found += after.length + 1;
      foundByAll += after.length + 1;
      reads.after[char] = after;
    }
    return after;
  }

  forgetFound(): void {
    if (this.found === 0) return;
    this.found = 0;
    for (const { reads, readsAtStart } of this.heads) {
      if (reads) reads.after = [];
      if (readsAtStart) readsAtStart.after = [];
    }
  }
}

/** Adds a step to those that are open next, with the ways to it. */
function reach(open: Step[], step: Step, ways: number): void {
  if (step.nextWays === 0) open.push(step);
  step.nextWays += ways;
}
