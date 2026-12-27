type Json = Record<string, unknown>;

/** A keyword of a schema, and where it is, as a JSON Pointer. */
export interface KeywordPlace {
  keyword: string;
  path: string;
}

/** What checks values with a schema: the validators of the MCP SDK, or `z.fromJSONSchema`. */
export type SchemaReader = 'ajv' | 'cfworker' | 'zod';

/** Whether {@link readReferences} found where each `$ref` leads, or a keyword that it does not follow. */
export type References = { targets: ReadonlyMap<Json, unknown> } | { unread: KeywordPlace };

/** The keywords with one schema for a part of a value, those with a list of schemas, and those with one for each name. */
const ONE_SCHEMA = [
  'additionalItems',
  'additionalProperties',
  'contains',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
];
const SCHEMA_LISTS = ['allOf', 'anyOf', 'items', 'oneOf', 'prefixItems'];
const NAMED_SCHEMAS = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies'];
/** The keywords in which a name such as `id` is no keyword. */
const WITH_NAMES = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);

/** References that lead to another place in each validator, or that depend on how it came there. */
const UNREAD = ['$dynamicRef', '$recursiveRef', '__absolute_ref__', '__absolute_recursive_ref__'];

/** A pointer that is the same in a URL. */
const POINTER = /^#(?:\/(?:[\w$./-]|~[01])+)?$/;
/** The pointers that `z.fromJSONSchema` reads to their end. */
const DEFINITION = /^#(?:\/(?:\$defs|definitions)\/[^/%]+)?$/;
const NAME = /^[\w-]+$/;
/** A key that is the same in a pointer, with escapes or without: a validator keeps the place of a name as one. */
const PLAIN_KEY = /^(?:[^#%~/\s\p{C}]| (?!$))+$/u;

/** A key on the way from the root of a schema to a part of it; undefined for the root. */
type Step = { key: string; from: Step } | undefined;

/** A part of a schema that a validator reads as one. */
interface Place {
  part: unknown;
  step: Step;
  /** Whether it has an `$id`, or stands in a part with one, other than the root: `#` can mean that part there. */
  isBelow: boolean;
}

/**
 * Where the `$ref`s of a JSON Schema lead, if each of them is of a form that needs no address to be resolved:
 *
 * - `#`, or a JSON Pointer of plain characters to a part of the same document, where no `$id` but that of the root stands
 *   above. For `z.fromJSONSchema`, and where no reader is given, that is `#/$defs/name` only: Zod reads no more of a longer
 *   one.
 * - A plain name that is the `$id` of one part, where each `$id` in the schema is such a name, and no key above that part
 *   needs an escape in a pointer. TypeBox writes its recursive types so.
 *
 * It goes only where a validator does: from the root to the schemas that a keyword applies, and to those that a `$ref` leads
 * to. The first keyword there that is of another form is given instead. Examples, other values and unknown keywords are
 * not read, whatever they hold, but for an `$id` in them that has the same pointer or name: a validator can take it.
 */
export function readReferences(root: unknown, reader?: SchemaReader): References {
  const targets = new Map<Json, unknown>();
  const seen = [new Set<unknown>(), new Set<unknown>()];
  const places: Place[] = [{ part: root, step: undefined, isBelow: false }];
  let addresses: Addresses | undefined;
  let hasAddress = false;
  let named: Place | undefined;

  const targetOf = (reference: string, isBelow: boolean): Place | undefined => {
    if (reader === 'zod') return DEFINITION.test(reference) ? partAt(root, reference, reader) : undefined;
    addresses ??= addressesIn(root, reader);
    if (NAME.test(reference)) return addresses.names.get(reference);
    const isPlain = POINTER.test(reference) && (reader !== undefined || DEFINITION.test(reference));
    const target = isPlain && !isBelow ? partAt(root, reference, reader) : undefined;
    const { pointers } = addresses;
    const isTaken = pointers.has(reference.slice(1)) && pointers.get(reference.slice(1)) !== target?.part;
    return isTaken ? undefined : target;
  };

  for (const place of places) {
    const { part, step, isBelow } = place;
    if (!isRecord(part) || seen[Number(isBelow)].has(part)) continue;
    seen[Number(isBelow)].add(part);
    const wrong = wrongKeywordIn(part, reader);
    if (wrong) return { unread: { keyword: wrong, path: pathOf(step) } };
    const id = idOf(part, reader);
    hasAddress ||= id !== undefined && !NAME.test(id);
    for (const inner of schemasOf(place, reader)) places.push(inner);

    const { $ref } = part;
    if (typeof $ref !== 'string') continue;
    const target = targetOf($ref, isBelow);
    if (!isRecord(target?.part) && typeof target?.part !== 'boolean') {
      return { unread: { keyword: '$ref', path: pathOf(step) } };
    }
    if (NAME.test($ref)) named ??= place;
    targets.set(part, target.part);
    places.push(target);
  }
  return named && hasAddress ? { unread: { keyword: '$ref', path: pathOf(named.step) } } : { targets };
}

/** The schemas that the keywords of a schema apply. */
function* schemasOf({ part, step, isBelow }: Place, reader?: SchemaReader): Generator<Place> {
  const schema = part as Json;
  const placeOf = (inner: unknown, key: string, from: Step, isInBelow: boolean): Place => ({
    part: inner,
    step: { key, from },
    isBelow: isInBelow || idOf(inner, reader) !== undefined,
  });
  for (const keyword of ONE_SCHEMA) {
    if (isRecord(schema[keyword])) yield placeOf(schema[keyword], keyword, step, isBelow);
  }
  for (const keyword of [...SCHEMA_LISTS, ...NAMED_SCHEMAS]) {
    const held = schema[keyword];
    if (!isObject(held) || (keyword === 'items' && !Array.isArray(held))) continue;
    const isHeldBelow = isBelow || idOf(held, reader, WITH_NAMES.has(keyword)) !== undefined;
    const from = { key: keyword, from: step };
    for (const [key, inner] of Object.entries(held)) yield placeOf(inner, key, from, isHeldBelow);
  }
}

/** A reference that is not followed, or a keyword of another type, which one validator refuses and one reads. */
function wrongKeywordIn(schema: Json, reader?: SchemaReader): string | undefined {
  // The validator of a Worker keeps some of these at the schemas it has read, where none can see them
  const isOwn = (keyword: string) =>
    schema[keyword] !== undefined && Object.prototype.propertyIsEnumerable.call(schema, keyword);
  const { $ref, pattern, prefixItems } = schema;
  if ($ref !== undefined && typeof $ref !== 'string') return '$ref';
  if (Array.isArray(pattern)) return 'pattern';
  if (prefixItems !== undefined && !Array.isArray(prefixItems)) return 'prefixItems';
  // `z.fromJSONSchema` applies nothing for these
  const unread = reader === 'zod' ? undefined : UNREAD.find(isOwn);
  return unread ?? NAMED_SCHEMAS.find((keyword) => Array.isArray(schema[keyword]));
}

/** What a JSON Pointer leads to. */
function partAt(root: unknown, pointer: string, reader?: SchemaReader): Place | undefined {
  let part = root;
  let step: Step;
  let isBelow = false;
  let hasNames = false;
  for (const segment of pointer.split('/').slice(1)) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isObject(part) || !Object.hasOwn(part, key)) return undefined;
    part = (part as Json)[key];
    step = { key, from: step };
    hasNames = !hasNames && WITH_NAMES.has(key);
    isBelow ||= idOf(part, reader, hasNames) !== undefined;
  }
  return { part, step, isBelow };
}

/** What stands under the `$id`s and anchors of a schema. */
interface Addresses {
  /** The part with an address that ends in `#` and a text, by that text; undefined where several have it. */
  pointers: Map<string, unknown>;
  /** The part for each plain name; undefined where that is not sure. */
  names: Map<string, Place | undefined>;
}

/** Every `$id` and anchor in a schema, wherever a validator looks for one: in a value too. */
function addressesIn(root: unknown, reader?: SchemaReader): Addresses {
  const pointers = new Map<string, unknown>();
  const names = new Map<string, Place | undefined>();
  const addPointer = (text: string, part: unknown) => {
    const [, fragment = ''] = text.split('#', 2);
    const pointer = plainOf(fragment);
    if (pointer) pointers.set(pointer, pointers.has(pointer) && pointers.get(pointer) !== part ? undefined : part);
  };
  const seen = [new Set<unknown>(), new Set<unknown>()];
  const open = [{ part: root, step: undefined as Step, hasNames: false, isPlain: true }];
  for (const { part, step, hasNames, isPlain } of open) {
    if (!isObject(part) || seen[Number(hasNames)].has(part)) continue;
    seen[Number(hasNames)].add(part);
    const id = idOf(part, reader, hasNames);
    if (id !== undefined) {
      addPointer(id, part);
      if (NAME.test(id)) {
        const isSure = isPlain && (!names.has(id) || names.get(id)?.part === part);
        names.set(id, isSure ? { part, step, isBelow: part !== root } : undefined);
      } else {
        // Any other address can stand for the last word in it
        for (const word of plainOf(id).match(/[\w-]+/g) ?? []) names.set(word, undefined);
      }
    }
    const { $anchor } = part as Json;
    if ($anchor && (!hasNames || typeof $anchor === 'string')) addPointer(`#${textOf($anchor)}`, part);
    for (const [key, inner] of Object.entries(part)) {
      if (!isObject(inner)) continue;
      open.push({
        part: inner,
        step: { key, from: step },
        hasNames: !hasNames && WITH_NAMES.has(key),
        isPlain: isPlain && PLAIN_KEY.test(key),
      });
    }
  }
  return { pointers, names };
}

/** The `$id` of a part, as its reader takes it. In the names of `properties` and the like, only a text is one. */
function idOf(part: unknown, reader?: SchemaReader, hasNames = false): string | undefined {
  if (!isRecord(part) || reader === 'zod') return undefined;
  const id = reader === 'ajv' ? part['$id'] : part['$id'] || part['id'];
  if (!id || (typeof id !== 'string' && (hasNames || reader === 'ajv'))) return undefined;
  return textOf(id);
}

function pathOf(step: Step): string {
  const segments: string[] = [];
  for (let at = step; at; at = at.from) segments.push(`/${segmentOf(at.key)}`);
  return segments.reverse().join('');
}

/** A key as a segment of a JSON Pointer. */
export const segmentOf = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');

/**
 * What a validator can read a part of an address as, as far as it is plain: without white space, up to a line separator,
 * and with each escape as its character, also one that is escaped again.
 */
function plainOf(address: string): string {
  const [text] = address.replace(/[\0- ]/g, '').split(/[\u2028\u2029]/, 1);
  return text.replace(/%(?:25)*([2-7][\da-f])/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
}

/** The text that a URL or a pattern is made of for a value of any type. */
export function textOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '';
  }
}

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;
const isRecord = (value: unknown): value is Json => isObject(value) && !Array.isArray(value);
