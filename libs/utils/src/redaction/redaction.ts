/**
 * Field redaction for structured log entries and recorded calls.
 *
 * Replaces the values of sensitive fields with '[REDACTED]'.
 */

const REDACTED = '[REDACTED]';
/** What stands in for an object or list below the depth limit, whose fields were not checked. */
const TRUNCATED = '[TRUNCATED]';

/** The fields a redaction hides: field names, matched case-insensitively, or a test on each key. */
export type RedactedFields = readonly string[] | ((key: string) => boolean);

interface WalkOptions {
  isSensitive: (key: string) => boolean;
  maxDepth: number;
  jsonText: boolean;
  /** How many fields the walk has hidden so far. */
  hidden: number;
}

/**
 * Redact sensitive fields from an object, also those of the class instances in it.
 *
 * Returns a copy and does not mutate the input. An object is read as JSON writes it, so a `toJSON()` applies. A class
 * instance with a sensitive field becomes a plain object, and an Error keeps its name and message in it; another one is
 * kept as it is.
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
  const options = { isSensitive: sensitiveKeyTest(fields), maxDepth, jsonText: false, hidden: 0 };
  const form = jsonFormOf(obj);
  return redactRecord(isObject(form) && !Array.isArray(form) ? form : obj, 0, options);
}

/**
 * A copy of a JSON value with its sensitive fields redacted at any depth, also inside strings that hold JSON.
 * In other strings it redacts bearer and basic credentials, JWTs, the credentials of a URL, and a value given to a
 * sensitive name (`?access_token=…`, `apiKey: "…"`, `TOKEN=…`).
 */
export function redactJson(value: unknown, fields: RedactedFields): unknown {
  return redactValue(value, 0, {
    isSensitive: sensitiveKeyTest(fields),
    maxDepth: Infinity,
    jsonText: true,
    hidden: 0,
  });
}

function sensitiveKeyTest(fields: RedactedFields): (key: string) => boolean {
  if (typeof fields === 'function') return fields;
  const names = new Set(fields.map((field) => field.toLowerCase()));
  return (key) => names.has(key.toLowerCase());
}

function redactValue(value: unknown, depth: number, options: WalkOptions): unknown {
  if (typeof value === 'string') return options.jsonText ? redactJsonText(value, depth, options) : value;
  if (!isObject(value) || ArrayBuffer.isView(value)) return value;
  const form = jsonFormOf(value);
  // A Date, for example, is a text in JSON
  if (!isObject(form)) return value;
  const isInstance = !Array.isArray(form) && !isPlainObject(form);
  if (isInstance && (options.jsonText || Object.keys(form).length === 0)) return value;
  if (depth >= options.maxDepth) return TRUNCATED;
  if (Array.isArray(form)) return form.map((item) => redactValue(item, depth + 1, options));
  if (!isInstance) return redactRecord(form, depth, options);

  const hiddenBefore = options.hidden;
  const redacted = redactRecord(membersOf(form), depth, options);
  return options.hidden === hiddenBefore ? value : redacted;
}

/** The own members of an instance, with the name and message of an Error, which are not among them. */
function membersOf(instance: object): Record<string, unknown> {
  const inherited = instance instanceof Error ? { name: instance.name, message: instance.message } : {};
  return Object.assign(inherited, instance);
}

/** What `JSON.stringify()` writes of an object: the result of its `toJSON()`, if it has one. */
function jsonFormOf(value: Record<string, unknown>): unknown {
  const { toJSON } = value;
  return typeof toJSON === 'function' ? toJSON.call(value) : value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function redactRecord(obj: Record<string, unknown>, depth: number, options: WalkOptions): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(obj)) {
    const isHidden = options.isSensitive(key);
    if (isHidden) options.hidden++;
    result[key] = isHidden ? REDACTED : redactValue(value, depth + 1, options);
  }

  return result;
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

function redactJsonText(text: string, depth: number, options: WalkOptions): string {
  const start = text.trimStart()[0];
  if (start !== '{' && start !== '[') return redactCredentialText(text, options.isSensitive);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return redactCredentialText(text, options.isSensitive);
  }
  const redacted = JSON.stringify(redactValue(parsed, depth, options));
  return redacted === JSON.stringify(parsed) ? text : redacted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
