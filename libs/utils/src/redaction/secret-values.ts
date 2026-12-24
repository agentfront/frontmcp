/** Replaces secrets a value repeats, such as the credential of a request in the error of the API that refused it. */

import { escapeRegex } from '../uri/uri-template';
import { jsonFormOf, REDACTED, redactParts } from './redact-parts';

/** A shorter text is no secret, and replacing every `2` of an answer would leave nothing to read. */
const MIN_SECRET_LENGTH = 4;

/** The most characters one character of a secret is written with, as in `&#x00002f;`. */
const MAX_WRITTEN_LENGTH = 10;

/** The characters an escape begins with, and those written for another character. */
const ESCAPE_STARTS = new Set(['%', '+', '\\', '&', '\ufffd']);

const HTML_NAMES: Readonly<Record<string, string>> = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };

/** `&#x2F;` or `&#47;` */
const HTML_NUMBER = /&#(?:x([\da-f]{1,6})|(\d{1,7}));/iy;

interface WrittenSecret {
  secret: string;
  characters: WrittenCharacter[];
}

/** One character of a secret and the ways a text writes it. */
interface WrittenCharacter {
  character: string;
  /** Forms whose letters keep their case. */
  exact: string[];
  /** Escapes, in lower case. */
  escapes: string[];
}

/**
 * A JSON value with each of the secrets replaced by `[REDACTED]` in its strings, names and numbers, also where a secret
 * is written with JSON escapes, percent-encoded or HTML-escaped. The parts that hold none are not copied. A secret
 * shorter than 4 characters is left. `onFound` is called with each secret that is replaced. A `Map`, `Set` or `Error`
 * that holds one becomes what `sanitizeToJson()` gives for it.
 */
export function redactSecrets(value: unknown, secrets: readonly string[], onFound?: (secret: string) => void): unknown {
  const written = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
    .map((secret) => ({ secret, characters: Array.from(secret, writtenForms) }));
  if (written.length === 0) return value;
  const starts = startsOf(written);
  const redact = (text: string) => redactText(text, written, starts, onFound);
  return redactParts(value, {
    name: redact,
    leaf: (part) => {
      const text = String(part);
      const redacted = redact(text);
      return redacted === text ? part : redacted;
    },
    formOf: sanitizedFormOf,
  });
}

/** An object as `sanitizeToJson()` gives it where JSON writes nothing of it, and its JSON form otherwise. */
function sanitizedFormOf(value: object): unknown {
  if (value instanceof Map) return Object.fromEntries(Array.from(value, ([name, member]) => [String(name), member]));
  if (value instanceof Set) return [...value];
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  return jsonFormOf(value);
}

/** Finds where one of the secrets can stand: the first two characters of one, each in any form. */
function startsOf(secrets: WrittenSecret[]): RegExp {
  const anyForm = ({ exact, escapes }: WrittenCharacter) =>
    `(?:${['&#', ...exact, ...escapes].map(escapeRegex).join('|')})`;
  const starts = secrets.map(({ characters: [first, second] }) => anyForm(first) + anyForm(second));
  return new RegExp(['&#', ...starts].join('|'), 'gi');
}

function redactText(
  text: string,
  secrets: WrittenSecret[],
  starts: RegExp,
  onFound?: (secret: string) => void,
): string {
  let redacted = '';
  let copiedUpTo = 0;
  starts.lastIndex = 0;
  for (let start = starts.exec(text); start; start = starts.exec(text)) {
    starts.lastIndex = start.index + 1;
    for (const { secret, characters } of secrets) {
      const length = writtenLength(text, start.index, characters);
      if (length === 0) continue;
      onFound?.(secret);
      redacted += text.slice(copiedUpTo, start.index) + REDACTED;
      copiedUpTo = starts.lastIndex = start.index + length;
      break;
    }
  }
  return copiedUpTo === 0 ? text : redacted + text.slice(copiedUpTo);
}

/** How many characters the text writes the secret with at `start`; 0 when it doesn't stand there. */
function writtenLength(text: string, start: number, secret: WrittenCharacter[]): number {
  if (!ESCAPE_STARTS.has(text[start]) && !text.startsWith(secret[0].character, start)) return 0;
  // A `%` can be itself or the start of an escape: each reading is followed
  let ends = new Set([start]);
  for (const written of secret) {
    const nextEnds = new Set<number>();
    for (const end of ends) addEndsOf(nextEnds, text, end, written);
    if (nextEnds.size === 0) return 0;
    ends = nextEnds;
  }
  return Math.max(...ends) - start;
}

/** Adds where the character ends when it stands at `at`, for each way to read it there. */
function addEndsOf(ends: Set<number>, text: string, at: number, written: WrittenCharacter): void {
  const { character, exact, escapes } = written;
  if (!ESCAPE_STARTS.has(text[at])) {
    if (text.startsWith(character, at)) ends.add(at + character.length);
    return;
  }
  const ahead = text.slice(at, at + MAX_WRITTEN_LENGTH * character.length);
  const lowerCaseAhead = ahead.toLowerCase();
  for (const form of exact) if (ahead.startsWith(form)) ends.add(at + form.length);
  for (const form of escapes) if (lowerCaseAhead.startsWith(form)) ends.add(at + form.length);

  HTML_NUMBER.lastIndex = at;
  const [reference, hexCode, decimalCode] = HTML_NUMBER.exec(text) ?? [];
  if (reference === undefined) return;
  const code = hexCode === undefined ? Number(decimalCode) : parseInt(hexCode, 16);
  if (code === character.codePointAt(0)) ends.add(at + reference.length);
}

function writtenForms(character: string): WrittenCharacter {
  // As it is, and in JSON, which writes `\"`, `\\` and `\t`, and may write `\/`
  const exact = [character, `\\${character}`, JSON.stringify(character).slice(1, -1)];
  if (character === ' ') exact.push('+');
  // A single byte that was read as UTF-8
  if (character > '\x7f') exact.push('\ufffd');
  const codeUnits = Array.from({ length: character.length }, (_, unit) => character.charCodeAt(unit));
  const escapes = [
    codeUnits.map((unit) => `\\u${hex(unit, 4)}`).join(''),
    Array.from(new TextEncoder().encode(character), (byte) => `%${hex(byte, 2)}`).join(''),
  ];
  // The single byte a header is sent with
  if (character > '\x7f' && character <= '\xff') escapes.push(`%${hex(codeUnits[0], 2)}`);
  if (HTML_NAMES[character] !== undefined) escapes.push(`&${HTML_NAMES[character]};`);
  return { character, exact, escapes };
}

function hex(value: number, digits: number): string {
  return value.toString(16).padStart(digits, '0');
}
