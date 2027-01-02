/**
 * Reads the ways a text can write a character: as it is, percent-encoded, or as JSON or HTML escape it. A character is
 * read as the bytes of its UTF-8 form, its units.
 */

const PERCENT = 0x25;
const AMPERSAND = 0x26;
const HASH = 0x23;
export const SEMICOLON = 0x3b;
const BACKSLASH = 0x5c;
const LOWER_U = 0x75;
const LOWER_X = 0x78;
const REPLACEMENT = 0xfffd;
/** The most units a character has. */
export const MOST_UNITS = 4;
/** The most ways to read an escape besides as it is. */
const MOST_READINGS = 2;

/** The most characters a text writes one character of a secret with: `\ud83d\ude00` or `%F0%9F%98%80`. */
export const LONGEST_WRITTEN = 12;

/** The value of each hexadecimal digit, -1 for another character. */
const HEX_DIGITS = Int8Array.from({ length: 128 }, (_, code) => {
  const digit = parseInt(String.fromCharCode(code), 16);
  return Number.isNaN(digit) ? -1 : digit;
});

const HTML_NAMES: readonly (readonly [name: string, unit: number])[] = [
  ['amp;', AMPERSAND],
  ['apos;', 0x27],
  ['lt;', 0x3c],
  ['gt;', 0x3e],
  ['quot;', 0x22],
];
/** For each character, those of the names that begin with it in any case. */
const NAMES_FROM = Array.from({ length: 128 }, (_, code) => {
  const names = HTML_NAMES.filter(([name]) => name.charCodeAt(0) === (code | 0x20));
  return names.length > 0 ? names : undefined;
});

/** What was read last: the units of each reading, {@link MOST_UNITS} places for one, their number, and where it ends. */
export const readings = {
  count: 0,
  units: new Uint8Array(MOST_READINGS * MOST_UNITS),
  unitCounts: new Uint8Array(MOST_READINGS),
  ends: new Int32Array(MOST_READINGS),
};

/** Whether a character begins an escape. */
export function beginsEscape(code: number): boolean {
  return code === PERCENT || code === BACKSLASH || code === AMPERSAND;
}

/** Whether an escape can stand at `at`, by its first two characters. */
export function canBeEscape(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  if (!beginsEscape(code)) return false;
  if (code === BACKSLASH) return true;
  const next = text.charCodeAt(at + 1);
  return next < 128 && (code === PERCENT ? HEX_DIGITS[next] >= 0 : next === HASH || NAMES_FROM[next] !== undefined);
}

/** Puts the character that stands at `at`, as it is, into {@link readings}. */
export function readRaw(text: string, at: number): void {
  readings.count = 0;
  addRaw(text, at);
}

/** Puts what an escape at `at` can write into {@link readings}; nothing when none stands there. */
export function readEscapes(text: string, at: number): void {
  readings.count = 0;
  const code = text.charCodeAt(at);
  if (code === PERCENT) readPercent(text, at);
  else if (code === BACKSLASH) readBackslash(text, at);
  else if (code === AMPERSAND) readReference(text, at);
}

/** `%2F`; a character beyond ASCII as its UTF-8 bytes (`%C3%A9`), or as one Latin-1 byte (`%E9`). */
function readPercent(text: string, at: number): void {
  const lead = hexAt(text, at + 1, 2);
  if (lead < 0) return;
  add(lead, at + 3);
  if (lead < 0xc2 || lead > 0xf4) return;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
  const first = readings.count * MOST_UNITS;
  readings.units[first] = lead;
  for (let index = 1; index < length; index++) {
    const from = at + 3 * index;
    const unit = text.charCodeAt(from) === PERCENT ? hexAt(text, from + 1, 2) : -1;
    if (unit < 0x80 || unit > 0xbf) return;
    readings.units[first + index] = unit;
  }
  readings.unitCounts[readings.count] = length;
  readings.ends[readings.count++] = at + 3 * length;
}

/** `\"`, `\/` or any other character after a backslash, and `\u002f`. */
function readBackslash(text: string, at: number): void {
  if (at + 1 >= text.length) return;
  const next = text.charCodeAt(at + 1);
  addRaw(text, at + 1);
  const code = next === LOWER_U ? hexAt(text, at + 2, 4) : -1;
  if (code < 0) return;
  const isPair = code >= 0xd800 && code < 0xdc00 && text.startsWith('\\u', at + 6);
  const low = isPair ? hexAt(text, at + 8, 4) : -1;
  if (low < 0xdc00 || low > 0xdfff) add(code, at + 6);
  else add(0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00), at + LONGEST_WRITTEN);
}

/** `&amp;`, `&#47;` or `&#x2F;` */
function readReference(text: string, at: number): void {
  const next = text.charCodeAt(at + 1);
  if (next === HASH) return readNumberReference(text, at);
  const names = next < 128 ? NAMES_FROM[next] : undefined;
  if (!names) return;
  for (const [name, unit] of names) {
    if (startsWithName(text, at + 1, name)) return add(unit, at + 1 + name.length);
  }
}

function readNumberReference(text: string, at: number): void {
  const isHex = (text.charCodeAt(at + 2) | 0x20) === LOWER_X;
  const [base, most] = isHex ? [16, 6] : [10, 7];
  const from = at + (isHex ? 3 : 2);
  let code = 0;
  let end = from;
  for (; end < from + most; end++) {
    const digit = digitAt(text, end);
    if (digit < 0 || digit >= base) break;
    code = code * base + digit;
  }
  if (end > from && text.charCodeAt(end) === SEMICOLON && code <= 0x10ffff) add(code, end + 1);
}

/** Whether `name`, in lower case, stands at `at` in any case. */
function startsWithName(text: string, at: number, name: string): boolean {
  for (let index = 0; index < name.length - 1; index++) {
    if ((text.charCodeAt(at + index) | 0x20) !== name.charCodeAt(index)) return false;
  }
  return text.charCodeAt(at + name.length - 1) === SEMICOLON;
}

function digitAt(text: string, at: number): number {
  const code = text.charCodeAt(at);
  return code < 128 ? HEX_DIGITS[code] : -1;
}

/** The number that `digits` hexadecimal digits at `at` write, or -1. */
function hexAt(text: string, at: number, digits: number): number {
  let value = 0;
  for (let index = at; index < at + digits; index++) {
    const digit = digitAt(text, index);
    if (digit < 0) return -1;
    value = value * 16 + digit;
  }
  return value;
}

function addRaw(text: string, at: number): void {
  const point = text.codePointAt(at) ?? REPLACEMENT;
  add(point, point > 0xffff ? at + 2 : at + 1);
}

/** Adds a reading: a character, and where the text goes on after it. */
function add(point: number, end: number): void {
  const { units, unitCounts, ends } = readings;
  const first = readings.count * MOST_UNITS;
  const code = point >= 0xd800 && point < 0xe000 ? REPLACEMENT : point;
  const count = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  let rest = code;
  for (let index = count - 1; index > 0; index--) {
    units[first + index] = 0x80 | (rest & 0x3f);
    rest >>= 6;
  }
  units[first] = count === 1 ? code : count === 2 ? 0xc0 | rest : count === 3 ? 0xe0 | rest : 0xf0 | rest;
  unitCounts[readings.count] = count;
  ends[readings.count++] = end;
}

/** The units of the reading with this number. */
export function unitsOf(reading: number): Uint8Array {
  return readings.units.subarray(reading * MOST_UNITS, reading * MOST_UNITS + readings.unitCounts[reading]);
}
