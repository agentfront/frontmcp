/**
 * Field redaction for structured log entries and recorded calls.
 *
 * Replaces the values of sensitive fields with '[REDACTED]'.
 */

import { jsonFormOf, REDACTED, redactParts, type PartsRedaction } from './redact-parts';

/** The fields a redaction hides: field names, matched case-insensitively, or a test on each key. */
export type RedactedFields = readonly string[] | ((key: string) => boolean);

/**
 * Redact sensitive fields from an object, also those of the class instances in it.
 *
 * Returns a copy and does not mutate the input. A class instance with a sensitive field becomes a plain object, as in
 * JSON, and an Error keeps its name and message in it; another one is kept as it is.
 *
 * @param obj - Object to redact fields from
 * @param fields - Field names to redact (case-insensitive), or a test on each key
 * @param maxDepth - Maximum recursion depth (default: 5); an object or list below it becomes '[TRUNCATED]'
 * @returns New object with sensitive fields replaced by '[REDACTED]'
 */
export function redactFields(
  obj: Record<string, unknown>,
  fields: RedactedFields,
  maxDepth = 5,
): Record<string, unknown> {
  if (typeof fields !== 'function' && fields.length === 0) return obj;
  const hides = sensitiveKeyTest(fields);
  // An object whose `toJSON()` gives no object is redacted by its members, so the result is a record
  const formOf = (value: object) => {
    const form = loggedFormOf(value);
    return value === obj && (typeof form !== 'object' || form === null) ? value : form;
  };
  return redactParts(obj, { hides, maxDepth, copies: true, formOf }) as Record<string, unknown>;
}

/** The JSON form of an object, with the name and message of an Error, which JSON leaves out. */
function loggedFormOf(value: object): unknown {
  const form = jsonFormOf(value);
  if (form !== value || !(value instanceof Error) || Object.keys(value).length === 0) return form;
  return Object.assign({ name: value.name, message: value.message }, value);
}

/**
 * A copy of a JSON value with its sensitive fields redacted at any depth, also inside strings that hold JSON.
 * In other strings it redacts bearer and basic credentials, JWTs, the credentials of a URL, and a value given to a
 * sensitive name (`?access_token=…`, `apiKey: "…"`, `TOKEN=…`).
 */
export function redactJson(value: unknown, fields: RedactedFields): unknown {
  const hides = sensitiveKeyTest(fields);
  const redaction: PartsRedaction = {
    leaf: (part) => (typeof part === 'string' ? redactJsonText(part, hides, redaction) : part),
    hides,
  };
  return redactParts(value, redaction);
}

function sensitiveKeyTest(fields: RedactedFields): (key: string) => boolean {
  if (typeof fields === 'function') return fields;
  const names = new Set(fields.map((field) => field.toLowerCase()));
  return (key) => names.has(key.toLowerCase());
}

/** A credential after `Bearer` or `Basic`: 8 or more token characters with a digit or a symbol, or 20 or more letters. */
const AUTH_SCHEME_CREDENTIAL = /\b(Bearer|Basic)([ \t]+)(?:(?=[\w.~+/-]*[\d.~+/_-])[\w.~+/-]{8,}|[A-Za-z]{20,})=*/gi;
const JWT = /(?<![\w-])eyJ[\w-]+(?:\.[\w-]*){2,4}/g;
const URL_CREDENTIALS = /(?<![a-z\d+.-])([a-z][a-z\d+.-]*:\/\/)[^\s/?#@]+@/gi;
/** `name=` or `name:`, at the start, in a URL query or fragment, or after a space, quote, comma or brace. */
const VALUE_NAME = /(?:^|[?&#;,{("'\s])(["']?)([A-Za-z_][\w.-]*)\1[ \t]*[:=][ \t]*/g;
/** The value after a name: quoted, or up to a space, quote or separator, with the credential after a `Bearer` or `Basic`. */
const NAMED_VALUE = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|(?:(?:Bearer|Basic)[ \t]+)?[^\s"'&#;?,)}]+/iy;

function redactNamedValues(text: string, isSensitive: (key: string) => boolean): string {
  let redacted = '';
  let copiedUpTo = 0;
  VALUE_NAME.lastIndex = 0;
  for (let name = VALUE_NAME.exec(text); name; name = VALUE_NAME.exec(text)) {
    if (!isSensitive(name[2])) continue;
    NAMED_VALUE.lastIndex = VALUE_NAME.lastIndex;
    const value = NAMED_VALUE.exec(text)?.[0];
    if (value === undefined) continue;
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    redacted += `${text.slice(copiedUpTo, VALUE_NAME.lastIndex)}${quote}${REDACTED}${quote}`;
    copiedUpTo = VALUE_NAME.lastIndex + value.length;
    VALUE_NAME.lastIndex = copiedUpTo;
  }
  return copiedUpTo === 0 ? text : redacted + text.slice(copiedUpTo);
}

function redactCredentialText(text: string, isSensitive: (key: string) => boolean): string {
  const withoutCredentials = text
    .replace(AUTH_SCHEME_CREDENTIAL, `$1$2${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  return redactNamedValues(withoutCredentials, isSensitive);
}

function redactJsonText(text: string, isSensitive: (key: string) => boolean, redaction: PartsRedaction): string {
  const start = text.trimStart()[0];
  if (start !== '{' && start !== '[') return redactCredentialText(text, isSensitive);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return redactCredentialText(text, isSensitive);
  }
  const redacted = redactParts(parsed, redaction);
  return redacted === parsed ? text : JSON.stringify(redacted);
}
