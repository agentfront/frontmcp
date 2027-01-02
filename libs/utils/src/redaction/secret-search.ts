/**
 * Finds secrets in texts, in one pass over each: an Aho-Corasick automaton over the characters a text stands for. An
 * escape can be read as the character it writes or as the characters it is made of. Each way to read is followed, up to
 * a fixed number of them at once, and the text as it is always. A step takes the same work whatever the text has right
 * of a secret and however many secrets there are, so the time of a search grows with the length of the text alone and
 * tells nothing of a secret.
 */

import { REDACTED } from './redact-parts';
import {
  beginsEscape,
  canBeEscape,
  LONGEST_WRITTEN,
  MOST_UNITS,
  readEscapes,
  readings,
  readRaw,
  SEMICOLON,
  unitsOf,
} from './written-units';

/** A shorter text is no secret, and replacing every `2` of an answer would leave nothing to read. */
const MIN_SECRET_LENGTH = 4;

/**
 * How many ways to read the text before a place are followed at once, besides the text as it is. Each of several escape
 * characters in a row can begin an escape or end one, so a secret that holds more of them in a row can need more ways.
 */
const WAYS = 4;

/** The places a way can lead to from one: more than the characters one is written with, and a power of two. */
const AHEAD = 16;

/** For how many places where finds that overlap end their start is looked for; the others begin within those. */
const MOST_STARTS = 16;

/**
 * How many characters the secrets may have together in all the texts that garble some of their characters beyond ASCII
 * and not others, in equal parts. Alone, a password of 12 characters can have 10 such ones.
 */
const MOST_MIXED = 2 ** 14;
const BEYOND_ASCII = /[^\0-\x7f]/gu;

/** The units a number is written with: digits, `.`, `-`, `e`, and the `+` of an exponent, which counts as a space. */
const NUMBER_UNITS = new Set(Array.from('0123456789.-eE ', (character) => character.charCodeAt(0)));

/**
 * The units that count as another one: `+` is a space in a form, and the letter of `\n` or `\t` can stand for the
 * letter or for the control character.
 */
const SAME_UNITS: ReadonlyMap<number, number> = new Map(
  ['+ ', '\nn', '\tt', '\rr', '\bb', '\ff'].map(([from, to]) => [from.charCodeAt(0), to.charCodeAt(0)]),
);

/** How many numbers the automata that are kept may have together: 4 bytes each. */
const KEPT_TABLE_SIZE = 2 ** 21;

/** Where a search is in its text, and what it found and has not written yet. */
export interface SearchPlace {
  position: number;
  /** The state there, while the text was read as it is for as long as the longest secret: all ways have come to one. */
  state: number;
  /** From where on that is so again. */
  plainFrom: number;
  /** The state of the text read as it is, up to `rawUpTo`, while there are several ways. */
  rawState: number;
  rawUpTo: number;
  /** The states at the next {@link AHEAD} places, {@link WAYS} for each, and whether an escape ends there. */
  states: Int32Array;
  isReached: Uint8Array;
  found: Found[];
  copiedUpTo: number;
  written: string[];
}

export interface Found {
  start: number;
  end: number;
  pattern: number;
  /** At how many places the finds that became this one end. */
  ends: number;
}

/** What a secret is looked for as. */
interface Pattern {
  secret: string;
  units: number[];
  /** How many characters a text has for it that writes it as it is. */
  length: number;
}

export class SecretSearch {
  /** The length of the shortest text that can hold one of the secrets. */
  readonly shortest: number;
  /** Whether a number can hold one of the secrets. */
  readonly inNumbers: boolean;
  /** How many numbers the automaton has. */
  readonly size: number;

  private readonly patterns: Pattern[];
  /** The next state for a state and a class of units, or `~` of it when a secret ends there. */
  private readonly next: Int32Array;
  /** How many classes of units there are. Class 0 is that of the units no secret has. */
  private readonly classes: number;
  private readonly classOfUnit = new Uint16Array(256);
  /** For each state, the longest pattern that ends there, from 1 on. */
  private readonly patternAt: Int32Array;
  /** For each state, how many units it stands for, and its place among those that end like it: `first` up to `last`. */
  private readonly depth: Int32Array;
  private readonly first: Int32Array;
  private readonly last: Int32Array;
  private readonly longest: number;
  /** The states in which a secret ended since the last {@link keepWritten}, each with the place it ended at. */
  private readonly ended: number[] = [];
  /** That of the texts that are searched in one go, while none of them is. */
  private unusedPlace: SearchPlace | undefined;

  constructor(secrets: readonly string[]) {
    this.patterns = secrets.flatMap((secret) => patternsOf(secret, MOST_MIXED / secrets.length));
    this.longest = this.patterns.reduce((most, { units }) => Math.max(most, units.length), 0);
    this.shortest = this.patterns.reduce((least, { length }) => Math.min(least, length), Infinity);
    this.inNumbers = this.patterns.some(({ units }) => units.every((unit) => NUMBER_UNITS.has(unit)));
    this.classes = this.classify();

    const states = 1 + this.patterns.reduce((sum, { units }) => sum + units.length, 0);
    this.size = states * this.classes;
    this.next = new Int32Array(this.size);
    this.patternAt = new Int32Array(states);
    this.depth = new Int32Array(states);
    this.first = new Int32Array(states);
    this.last = new Int32Array(states);
    let used = 1;
    this.patterns.forEach(({ units }, index) => {
      let state = 0;
      for (const unit of units) {
        const at = state * this.classes + this.classOfUnit[unit];
        const depth = this.depth[state] + 1;
        state = this.next[at] ||= used++;
        this.depth[state] = depth;
      }
      this.patternAt[state] ||= index + 1;
    });
    this.connect(used);
  }

  /** The text with `[REDACTED]` in place of each secret, and the text itself when it holds none. */
  redact(text: string, onFound?: (secret: string) => void): string {
    if (text.length < this.shortest) return text;
    const place = this.unusedPlace ?? this.newPlace();
    // `onFound` can redact another text
    this.unusedPlace = undefined;
    place.position = place.state = place.plainFrom = place.copiedUpTo = 0;
    this.advance(text, place, text.length);
    const redacted = this.finish(text, place, onFound);
    this.unusedPlace = place;
    return redacted;
  }

  /** A search of one more text, which goes on with {@link advance} and ends with {@link finish}. */
  newPlace(): SearchPlace {
    const states = new Int32Array(AHEAD * WAYS);
    const isReached = new Uint8Array(AHEAD);
    return {
      position: 0,
      state: 0,
      plainFrom: 0,
      rawState: 0,
      rawUpTo: 0,
      states,
      isReached,
      found: [],
      copiedUpTo: 0,
      written: [],
    };
  }

  /** Reads on up to `until`, or a few characters past it. */
  advance(text: string, place: SearchPlace, until: number): void {
    while (place.position < until) {
      if (place.position >= place.plainFrom) this.readPlainText(text, place, until);
      else this.readWays(text, place, until);
    }
  }

  /** Reads characters that stand for themselves, up to the next escape. */
  private readPlainText(text: string, place: SearchPlace, until: number): void {
    const { next, classes, classOfUnit, patterns, patternAt } = this;
    let { position, state } = place;
    while (position < until) {
      const code = text.charCodeAt(position);
      let end = position + 1;
      if (code < 128) {
        if (canBeEscape(text, position)) {
          readEscapes(text, position);
          if (readings.count > 0) {
            place.states.fill(0);
            place.states[(position % AHEAD) * WAYS] = place.rawState = state;
            place.rawUpTo = position;
            place.plainFrom = position + 1;
            break;
          }
        }
        state = next[state * classes + classOfUnit[code]];
        if (state < 0) {
          state = ~state;
          const pattern = patternAt[state] - 1;
          keep(place.found, end - patterns[pattern].length, end, pattern);
        }
      } else {
        readRaw(text, position);
        end = readings.ends[0];
        for (let index = 0; index < readings.unitCounts[0]; index++) {
          state = next[state * classes + classOfUnit[readings.units[index]]];
          if (state >= 0) continue;
          state = ~state;
          const pattern = patternAt[state] - 1;
          keep(place.found, end - patterns[pattern].length, end, pattern);
        }
      }
      position = end;
    }
    place.position = position;
    place.state = state;
  }

  /** Reads on in each way, until the ways have come to one: after as much plain text as the longest secret. */
  private readWays(text: string, place: SearchPlace, until: number): void {
    const { next, classes, classOfUnit } = this;
    const { states, isReached } = place;
    let { position } = place;
    for (; position < until && position < place.plainFrom; position++) {
      const from = (position % AHEAD) * WAYS;
      const code = text.charCodeAt(position);
      if (beginsEscape(code)) {
        readEscapes(text, position);
        for (let reading = 0; reading < readings.count; reading++) this.follow(place, from, reading);
      }
      const ahead = (position + 1) % AHEAD;
      if (position >= place.rawUpTo) this.readAsItIs(text, place, position);
      if (isInPair(text, position)) {
        // Read with the half before it
      } else if (code >= 128) {
        readRaw(text, position);
        this.follow(place, from, 0);
      } else {
        const unitClass = classOfUnit[code];
        for (let way = 0; way < WAYS; way++) {
          const state = next[states[from + way] * classes + unitClass];
          if (isReached[ahead]) this.arrive(states, state, position + 1);
          else states[ahead * WAYS + way] = state < 0 ? this.end(state, position + 1) : state;
        }
      }
      if (this.ended.length > 0) this.keepWritten(text, place.found);
      states.fill(0, from, from + WAYS);
      isReached[position % AHEAD] = 0;
    }
    if (position === place.plainFrom && isInPair(text, position)) place.plainFrom++;
    place.position = position;
    place.state = place.rawState;
  }

  /** Goes on with the character at `position` in the text as it is. */
  private readAsItIs(text: string, place: SearchPlace, position: number): void {
    const { next, classes, classOfUnit, patterns, patternAt } = this;
    readRaw(text, position);
    const end = readings.ends[0];
    for (let index = 0; index < readings.unitCounts[0]; index++) {
      const state = next[place.rawState * classes + classOfUnit[readings.units[index]]];
      place.rawState = state < 0 ? ~state : state;
      if (state >= 0) continue;
      const pattern = patternAt[place.rawState] - 1;
      keep(place.found, end - patterns[pattern].length, end, pattern);
    }
    place.rawUpTo = end;
  }

  /** Goes on from each way at a place with one of {@link readings}. */
  private follow(place: SearchPlace, from: number, reading: number): void {
    const { next, classes, classOfUnit } = this;
    const end = readings.ends[reading];
    const plainFrom = end + this.longest;
    if (plainFrom > place.plainFrom) place.plainFrom = plainFrom;
    const ahead = end % AHEAD;
    place.isReached[ahead] = 1;
    const lastUnit = reading * MOST_UNITS + readings.unitCounts[reading];
    for (let way = 0; way < WAYS; way++) {
      let state = place.states[from + way];
      for (let index = reading * MOST_UNITS; index < lastUnit; index++) {
        state = next[(state < 0 ? ~state : state) * classes + classOfUnit[readings.units[index]]];
      }
      this.arrive(place.states, state, end);
    }
  }

  /**
   * Adds a state to those at a place, of which the first stand for the most units. One that another ends like says
   * nothing more, and of too many the one that stands for the fewest units goes.
   */
  private arrive(states: Int32Array, arriving: number, end: number): void {
    const { depth, first, last } = this;
    let state = arriving < 0 ? this.end(arriving, end) : arriving;
    const to = (end % AHEAD) * WAYS;
    for (let at = to; at < to + WAYS; at++) {
      const other = states[at];
      const isDeeper = depth[state] > depth[other];
      const more = isDeeper ? state : other;
      const less = isDeeper ? other : state;
      states[at] = more;
      const isSuffix = first[less] <= first[more] && first[more] < last[less];
      state = isSuffix ? 0 : less;
    }
  }

  /** Notes that a secret ended. Returns the state without the mark for it. */
  private end(marked: number, end: number): number {
    const { ended } = this;
    const state = ~marked;
    const count = ended.length;
    if (count === 0 || ended[count - 2] !== state || ended[count - 1] !== end) ended.push(state, end);
    return state;
  }

  /** Writes the part of the text that no secret found from now on can reach into. */
  write(text: string, place: SearchPlace, onFound?: (secret: string) => void): void {
    const { position, found } = place;
    const settledUpTo = position - this.longest * LONGEST_WRITTEN;
    const open = found.findIndex(({ end }) => end > settledUpTo);
    this.replace(text, place, found.splice(0, open === -1 ? found.length : open), onFound);
  }

  /** The text that was searched up to its end, with `[REDACTED]` in place of each secret. */
  finish(text: string, place: SearchPlace, onFound?: (secret: string) => void): string {
    if (place.found.length > 0) this.replace(text, place, place.found.splice(0), onFound);
    if (place.copiedUpTo === 0) return text;
    return place.written.splice(0).join('') + text.slice(place.copiedUpTo);
  }

  private replace(text: string, place: SearchPlace, found: Found[], onFound?: (secret: string) => void): void {
    if (found.length === 0) return;
    const parts: string[] = [];
    for (const { start, end, pattern } of found) {
      onFound?.(this.patterns[pattern].secret);
      parts.push(text.slice(place.copiedUpTo, start), REDACTED);
      place.copiedUpTo = end;
    }
    place.written.push(parts.join(''));
  }

  /** Keeps the longest secret of each state in {@link ended}, which can be written with escapes. */
  private keepWritten(text: string, found: Found[]): void {
    const { ended, patterns } = this;
    for (let index = 0; index < ended.length; index += 2) {
      const pattern = this.patternAt[ended[index]] - 1;
      const end = ended[index + 1];
      const { units, length } = patterns[pattern];
      const last = found[found.length - 1];
      const isWithin = last?.ends >= MOST_STARTS && last.start < end && last.end > end - length;
      keep(found, isWithin ? last.start : writtenStart(text, end, units), end, pattern);
    }
    ended.length = 0;
  }

  /** Gives each unit of the patterns a class. Returns how many classes there are. */
  private classify(): number {
    let classes = 1;
    for (const { units } of this.patterns) {
      for (const unit of units) this.classOfUnit[unit] ||= classes++;
    }
    for (const [unit, same] of SAME_UNITS) this.classOfUnit[unit] = this.classOfUnit[same];
    return classes;
  }

  /** Fills in where each state goes for the units that do not continue its secret. */
  private connect(states: number): void {
    const { next, classes, patternAt, first, last } = this;
    const fallback = new Int32Array(states);
    const order = [0];
    for (const state of order) {
      for (let unitClass = 0; unitClass < classes; unitClass++) {
        const at = state * classes + unitClass;
        const shorter = state === 0 ? 0 : next[fallback[state] * classes + unitClass];
        if (next[at] === 0) {
          next[at] = shorter;
          continue;
        }
        const child = next[at];
        fallback[child] = shorter;
        patternAt[child] ||= patternAt[shorter];
        order.push(child);
      }
    }
    for (let at = 0; at < states * classes; at++) if (patternAt[next[at]] > 0) next[at] = ~next[at];

    // Numbers the states so that those that end like one follow it
    const sizes = new Int32Array(states).fill(1);
    for (const state of order.slice(1).reverse()) sizes[fallback[state]] += sizes[state];
    const free = new Int32Array(states);
    for (const state of order) {
      if (state !== 0) {
        first[state] = free[fallback[state]];
        free[fallback[state]] += sizes[state];
      }
      last[state] = first[state] + sizes[state];
      free[state] = first[state] + 1;
    }
  }
}

/** Adds a place that was found to those before it, as one place with those it overlaps. */
function keep(found: Found[], start: number, end: number, pattern: number): void {
  const one: Found = { start, end, pattern, ends: 1 };
  let after = found.length;
  while (after > 0 && found[after - 1].start >= end) after--;
  let from = after;
  while (from > 0 && found[from - 1].end > one.start) {
    const other = found[--from];
    // Named after the one that begins first, and of two that begin together after the longer
    if (other.start < one.start || (other.start === one.start && other.end > one.end)) {
      one.start = other.start;
      one.pattern = other.pattern;
    }
    one.ends = one.end === other.end ? Math.max(one.ends, other.ends) : one.ends + other.ends;
    one.end = Math.max(one.end, other.end);
  }
  if (from === found.length) found.push(one);
  else found.splice(from, after - from, one);
}

/** Where the text starts to write `units`, which end at `end`: the first place, where there are several. */
function writtenStart(text: string, end: number, units: readonly number[]): number {
  let starts = [end];
  for (let to = units.length; to > 0;) {
    let from = to - 1;
    while (isContinuation(units[from])) from--;
    const before: number[] = [];
    for (const start of starts) {
      const isReference = text.charCodeAt(start - 1) === SEMICOLON;
      for (let length = 1; length <= LONGEST_WRITTEN && length <= start; length++) {
        const at = start - length;
        // Characters, and escapes of those lengths: `\\n`, `%2F`, `\\u002f`, and more bytes or units of them
        if (length > 3 && length % 3 !== 0 && !isReference) continue;
        if (writes(text, at, start, units, from, to) && !before.includes(at)) before.push(at);
      }
    }
    if (before.length === 0) break;
    starts = before;
    to = from;
  }
  return Math.min(...starts);
}

/** Whether the text writes the character `units` have between `from` and `to` with what stands at `at` up to `end`. */
function writes(text: string, at: number, end: number, units: readonly number[], from: number, to: number): boolean {
  if (end - at <= 2) {
    readRaw(text, at);
    if (isRead(end, units, from, to)) return true;
  }
  if (!beginsEscape(text.charCodeAt(at))) return false;
  readEscapes(text, at);
  return isRead(end, units, from, to);
}

/** Whether one of {@link readings} ends at `end` and is the character `units` have between `from` and `to`. */
function isRead(end: number, units: readonly number[], from: number, to: number): boolean {
  for (let reading = 0; reading < readings.count; reading++) {
    if (readings.ends[reading] !== end || readings.unitCounts[reading] !== to - from) continue;
    const first = reading * MOST_UNITS;
    let index = from;
    while (index < to && sameUnit(readings.units[first + index - from]) === units[index]) index++;
    if (index === to) return true;
  }
  return false;
}

/** Whether the second half of a surrogate pair stands at `at`. */
const isInPair = (text: string, at: number): boolean =>
  (text.charCodeAt(at) & 0xfc00) === 0xdc00 && (text.charCodeAt(at - 1) & 0xfc00) === 0xd800;

const sameUnit = (unit: number): number => SAME_UNITS.get(unit) ?? unit;
const isContinuation = (unit: number): boolean => (unit & 0xc0) === 0x80;

/** The searches made last, by their secrets, so one is made once for the answers of one credential. */
const kept = new Map<string, SecretSearch>();
let keptSize = 0;

/** The search for these secrets; undefined when none of them has 4 characters. */
export function searchFor(secrets: readonly string[]): SecretSearch | undefined {
  const wanted = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  if (wanted.length === 0) return undefined;
  const key = JSON.stringify(wanted);
  const known = kept.get(key);
  const search = known ?? new SecretSearch(wanted);
  if (search.size > KEPT_TABLE_SIZE) return search;
  kept.delete(key);
  kept.set(key, search);
  if (!known) keptSize += search.size;
  for (const [oldest, { size }] of kept) {
    if (keptSize <= KEPT_TABLE_SIZE) break;
    kept.delete(oldest);
    keptSize -= size;
  }
  return search;
}

/**
 * What a secret is looked for as: its characters, those it stands for when it holds an escape itself, and with `\ufffd`
 * for those beyond ASCII, as where single bytes were read as UTF-8.
 */
function patternsOf(secret: string, mostMixed: number): Pattern[] {
  const patterns = [secret, unescaped(secret), ...garbled(secret, mostMixed)].map((text) => patternOf(secret, text));
  // What it stands for can be as short as one character
  if (patterns[1].length < MIN_SECRET_LENGTH) patterns.splice(1, 1);
  return [...new Map(patterns.map((pattern) => [pattern.units.join(), pattern])).values()];
}

/** The secret with `\ufffd` for some of its characters beyond ASCII, in each way, or for all where that is too many. */
function garbled(secret: string, mostMixed: number): string[] {
  const ways = 2 ** (secret.match(BEYOND_ASCII)?.length ?? 0);
  if (ways * secret.length > mostMixed) return [secret.replace(BEYOND_ASCII, '\ufffd')];
  return Array.from({ length: ways - 1 }, (_, way) => {
    let rest = way + 1;
    return secret.replace(BEYOND_ASCII, (character) => {
      const isGarbled = rest % 2 === 1;
      rest = Math.floor(rest / 2);
      return isGarbled ? '\ufffd' : character;
    });
  });
}

function patternOf(secret: string, text: string): Pattern {
  const units = Array.from(new TextEncoder().encode(text), sameUnit);
  return { secret, units, length: text.length };
}

/** The text with each escape as what it stands for. */
function unescaped(text: string): string {
  const units: number[] = [];
  for (let at = 0; at < text.length;) {
    readEscapes(text, at);
    if (readings.count === 0) readRaw(text, at);
    // The last reading is the longest
    const last = readings.count - 1;
    units.push(...unitsOf(last));
    at = readings.ends[last];
  }
  return new TextDecoder().decode(Uint8Array.from(units));
}
