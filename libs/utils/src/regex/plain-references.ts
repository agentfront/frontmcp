type Json = Record<string, unknown>;

/** A keyword of a schema, and where it is, as a JSON Pointer. */
export interface KeywordPlace {
  keyword: string;
  path: string;
}

/** What checks values with a schema: the validators of the MCP SDK, or `z.fromJSONSchema`. */
export type SchemaReader = 'ajv' | 'cfworker' | 'zod';

/** What {@link readReferences} found: where each `$ref` leads, or a keyword that it does not follow. */
export type References = FollowedReferences | { unread: KeywordPlace };

interface FollowedReferences {
  targets: ReadonlyMap<Json, unknown>;
  /** The schemas that a validator comes to by the other keywords. */
  applied: ReadonlySet<Json>;
  /** The first `$dynamicRef` in them, which is not followed. */
  dynamic?: KeywordPlace;
}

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
const UNREAD = ['$recursiveRef', '__absolute_ref__', '__absolute_recursive_ref__'];

/** A pointer without what a URL drops, and without escapes that would divide it once they are read. */
const POINTER = /^#(?:\/(?:[^#%~\s\p{C}]|~[01]| (?!$)|%(?!0|1|2[35f]|7[ef]|e2%80%a[89])[\da-f]{2})+)?$/iu;
/** The pointers that `z.fromJSONSchema` reads to their end, and those of them that mean the same to every reader. */
const DEFINITION_FOR_ZOD = /^#\/(?:\$defs|definitions)\/([^/]+)$/;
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
 * - `#`, or a JSON Pointer to a part of the same document, where no `$id` but that of the root stands above. Each key in it
 *   can be escaped, if no other key of the same part is the same text with or without escapes; one of letters, digits, `_`,
 *   `$`, `.`, `~` and `-` without an escape always means itself. For `z.fromJSONSchema`, and where no reader is given, that
 *   is `#/$defs/name` only: Zod reads no more of a longer one, and only `~0` and `~1` as escapes.
 * - A plain name that is the `$id` of one part, where each `$id` in the schema is such a name, and no key above that part
 *   needs an escape in a pointer. TypeBox writes its recursive types so.
 *
 * It goes only where a validator does: from the root to the schemas that a keyword applies, and to those that a `$ref` leads
 * to. The first keyword there that is of another form is given instead. Examples, other values and unknown keywords are
 * not read, whatever they hold, but for an `$id` in them that has the same pointer or name: a validator can take it.
 */
export function readReferences(root: unknown, reader?: SchemaReader): References {
  const targets = new Map<Json, unknown>();
  const seen = [new Set<Json>(), new Set<Json>()];
  const places: Place[] = [{ part: root, step: undefined, isBelow: false }];
  const shared: SharedTexts = new Map();
  let addresses: Addresses | undefined;
  let hasAddress = false;
  let named: Place | undefined;
  let dynamic: KeywordPlace | undefined;

  const targetOf = (reference: string, isBelow: boolean): Place | undefined => {
    if (reader === 'zod') return definitionForZod(root, reference);
    addresses ??= addressesIn(root, reader);
    if (NAME.test(reference)) return addresses.names.get(reference);
    const isPlain = POINTER.test(reference) && (reader !== undefined || isSameForAll(root, reference));
    const target = isPlain && !isBelow ? partAt(root, reference, shared, reader) : undefined;
    const { pointers } = addresses;
    const pointer = plainPointerOf(reference.slice(1));
    return pointers.has(pointer) && pointers.get(pointer) !== target?.part ? undefined : target;
  };

  for (const place of places) {
    const { part, step, isBelow } = place;
    if (!isRecord(part) || seen[Number(isBelow)].has(part)) continue;
    seen[Number(isBelow)].add(part);
    const wrong = wrongKeywordIn(part, reader);
    if (wrong) return { unread: { keyword: wrong, path: pathOf(step) } };
    // `z.fromJSONSchema` applies nothing for it
    if (reader !== 'zod' && part['$dynamicRef'] !== undefined) {
      dynamic ??= { keyword: '$dynamicRef', path: pathOf(step) };
    }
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
  if (named && hasAddress) return { unread: { keyword: '$ref', path: pathOf(named.step) } };
  return { targets, applied: new Set([...seen[0], ...seen[1]]), dynamic };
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

/** Whether every reader takes a pointer in the same way: Zod looks for each name in `$defs`, where a schema has them. */
function isSameForAll(root: unknown, reference: string): boolean {
  const isElsewhere = reference.startsWith('#/definitions/') && isRecord(root) && Boolean(root['$defs']);
  return DEFINITION.test(reference) && !isElsewhere;
}

/** For each part, the texts that more than one of its keys stands for, read with and without escapes. */
type SharedTexts = Map<object, Set<string>>;

/** The key that a segment of a pointer means; undefined where another key could be meant, too. */
function keyOf(part: object, segment: string, shared: SharedTexts): string | undefined {
  const text = unescaped(segment);
  // Bytes that are no character
  if (text.includes('%')) return undefined;
  const key = text.replaceAll('~1', '/').replaceAll('~0', '~');
  if (/^[\w$.~-]+$/.test(segment)) return key;
  let twice = shared.get(part);
  if (!twice) {
    twice = new Set();
    const once = new Set<string>();
    for (const known of Object.keys(part).map(unescaped)) (once.has(known) ? twice : once).add(known);
    shared.set(part, twice);
  }
  return twice.has(unescaped(key)) ? undefined : key;
}

/** What a JSON Pointer leads to. */
function partAt(root: unknown, pointer: string, shared: SharedTexts, reader?: SchemaReader): Place | undefined {
  let part = root;
  let step: Step;
  let isBelow = false;
  let hasNames = false;
  for (const segment of pointer.split('/').slice(1)) {
    const key = isObject(part) ? keyOf(part, segment, shared) : undefined;
    if (key === undefined || !Object.hasOwn(part as object, key)) return undefined;
    part = (part as Json)[key];
    step = { key, from: step };
    hasNames = !hasNames && WITH_NAMES.has(key);
    isBelow ||= idOf(part, reader, hasNames) !== undefined;
  }
  return { part, step, isBelow };
}

/** What `z.fromJSONSchema` reads for a `$ref`: it looks for a name in `$defs`, or in `definitions` where there is none. */
function definitionForZod(root: unknown, reference: string): Place | undefined {
  if (reference === '#') return { part: root, step: undefined, isBelow: false };
  const segment = DEFINITION_FOR_ZOD.exec(reference)?.[1];
  if (segment === undefined || !isRecord(root)) return undefined;
  const keyword = root['$defs'] ? '$defs' : 'definitions';
  const definitions = root[keyword];
  const name = segment.replaceAll('~1', '/').replaceAll('~0', '~');
  if (!isRecord(definitions) || !Object.hasOwn(definitions, name)) return undefined;
  const from: Step = { key: keyword, from: undefined };
  return { part: definitions[name], step: { key: name, from }, isBelow: false };
}

/** What stands under the `$id`s and anchors of a schema. */
interface Addresses {
  /** The part with an address that ends in `#` and a text, by its plain characters; undefined where several have them. */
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
    const pointer = plainPointerOf(fragment);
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
    if ($anchor) addPointer(`#${textOf($anchor)}`, part);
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

/** A pointer to compare: two that any validator takes for the same are one. All characters outside ASCII are the same here. */
const plainPointerOf = (pointer: string): string =>
  plainOf(pointer)
    .replace(/[ \x7f]/g, '')
    .replace(/(?:%[89a-f][\da-f]|[^!-~])+/gi, '\ufffd');

/** A text with its escapes read, if it can be read so. Half of a surrogate pair is another character in a URL. */
function unescaped(text: string): string {
  try {
    return decodeURIComponent(text).replace(/\p{Cs}/gu, '\ufffd');
  } catch {
    return text.replace(/\p{Cs}/gu, '\ufffd');
  }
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
