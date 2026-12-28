/** What the check of a call's arguments goes without: the `$ref`s of the input schema it can't follow. */
import { isJsonObject, listOf, valuesOf } from './openapi.names';

type Json = Record<string, unknown>;

/** The keywords of a schema that hold another one, a list of them, or a map of them by name. */
export const SUBSCHEMA_KEYWORDS = [
  'items',
  'additionalItems',
  'additionalProperties',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'unevaluatedItems',
  'unevaluatedProperties',
];
export const SUBSCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'prefixItems'];
export const SUBSCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'];

const UNNAMED_KEYWORDS = [...SUBSCHEMA_KEYWORDS, ...SUBSCHEMA_LIST_KEYWORDS, 'oneOf'];
const SAME_VALUE_KEYWORDS = ['allOf', 'anyOf', 'oneOf'];
/** The `$schema` with which the definitions are in `definitions`. */
const OTHER_VERSION = /^http:\/\/json-schema\.org\/draft-0[47]\/schema#$/;

/**
 * An input schema without the `$ref`s that `z.fromJSONSchema` can't follow, and their places as JSON Pointers. One of
 * them would make it refuse the whole schema. What stands beside a `$ref`, such as a `type`, stays. A schema that is
 * nested too deep to read is given back as it is.
 *
 * @param isWhole - Whether a `$ref` to `#` means this schema, not the document that it is a part of
 */
export function withoutUnresolvedRefs(root: unknown, isWhole = true): { schema: unknown; unchecked: string[] } {
  try {
    return readWithoutRefs(root, new References(root, isWhole));
  } catch {
    return { schema: root, unchecked: [] };
  }
}

function readWithoutRefs(root: unknown, refs: References): { schema: unknown; unchecked: string[] } {
  if (!refs.areLeftOut(root)) return { schema: root, unchecked: [] };
  const unchecked: string[] = [];

  const read = (part: unknown, at: string, within: readonly unknown[]): unknown => {
    if (Array.isArray(part)) return part.map((item, index) => read(item, `${at}/${index}`, within));
    // An object that holds itself is no JSON: `z.fromJSONSchema` says so
    if (!isJsonObject(part) || within.includes(part)) return part;

    const kept: Json = { ...part };
    const leaveOut = (keyword: string): void => {
      delete kept[keyword];
      unchecked.push(`${at}/${keyword}`);
    };
    if (Object.hasOwn(part, '$ref') && !refs.canFollow(part)) leaveOut('$ref');
    // A schema without its `$ref` takes more values, and these two would refuse a value for that
    if (refs.areLeftOut(part['not'])) leaveOut('not');
    if (part['maxContains'] !== undefined && refs.areLeftOut(part['contains'])) leaveOut('maxContains');

    const inside = [...within, part];
    for (const keyword of UNNAMED_KEYWORDS) {
      if (kept[keyword] !== undefined) kept[keyword] = read(kept[keyword], `${at}/${keyword}`, inside);
    }
    for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
      const byName = kept[keyword];
      if (!isJsonObject(byName)) continue;
      kept[keyword] = Object.fromEntries(
        Object.entries(byName).map(([name, item]) => [
          name,
          read(item, `${at}/${keyword}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`, inside),
        ]),
      );
    }
    // Such a branch takes what the others take too, and "exactly one" would refuse a value for that
    if (refs.areLeftOut(part['oneOf'])) openOneOf(kept);
    return kept;
  };

  return { schema: read(root, '', []), unchecked };
}

/** Lets a value match more than one branch of the `oneOf` of a schema. */
export function openOneOf(schema: Json): void {
  const { oneOf: branches, anyOf, allOf } = schema;
  delete schema['oneOf'];
  if (Array.isArray(anyOf)) schema['allOf'] = [...listOf(allOf), { anyOf: branches }];
  else schema['anyOf'] = branches;
}

/** What `z.fromJSONSchema` reads for a `$ref`: the schema itself for `#`, or one of its definitions. */
export function referredBy(root: unknown, ref: unknown): unknown {
  if (!isJsonObject(root) || typeof ref !== 'string') return undefined;
  if (ref === '#') return root;
  const holder = OTHER_VERSION.test(String(root['$schema'])) ? '#/definitions/' : '#/$defs/';
  const segment = ref.startsWith(holder) ? ref.slice(holder.length) : '/';
  const name = segment.replace(/~1/g, '/').replace(/~0/g, '~');
  const definitions = root['$defs'] ?? root['definitions'];
  if (segment.includes('/') || !isJsonObject(definitions) || !Object.hasOwn(definitions, name)) return undefined;
  return definitions[name];
}

/** The `$ref`s of a schema: where each one leads, and whether `z.fromJSONSchema` can follow it. */
class References {
  /** The schemas that lead back to each other for the same value have the same number. */
  private readonly loops = new Map<unknown, number>();
  /** The schemas in the order they are found in, and those of them whose loop is not read to its end. */
  private readonly found = new Map<unknown, number>();
  private readonly open: unknown[] = [];
  private readonly withLeftOut: ReadonlySet<unknown>;

  constructor(
    private readonly root: unknown,
    private readonly isWhole: boolean,
  ) {
    this.withLeftOut = this.readLeftOut();
  }

  /** Whether the `$ref` of a schema leads to one that says more of the value than the schema itself. */
  canFollow(schema: Json): boolean {
    const target = this.targetOf(schema['$ref']);
    return isJsonObject(target) ? this.loopOf(target) !== this.loopOf(schema) : Boolean(target);
  }

  /** Whether a `$ref` is left out of a part of the schema, or of one it leads to. */
  areLeftOut(part: unknown): boolean {
    return this.withLeftOut.has(part);
  }

  /** Reads every part of the schema once, and then goes back from each `$ref` that is left out to what holds it. */
  private readLeftOut(): Set<unknown> {
    const holders = new Map<unknown, unknown[]>([[this.root, []]]);
    const leftOut = new Set<unknown>();
    // Both grow while they are read
    for (const part of holders.keys()) {
      if (isJsonObject(part) && Object.hasOwn(part, '$ref') && !this.canFollow(part)) leftOut.add(part);
      for (const inner of this.partsOf(part)) {
        const known = holders.get(inner);
        if (known) known.push(part);
        else holders.set(inner, [part]);
      }
    }
    for (const part of leftOut) holders.get(part)?.forEach((holder) => leftOut.add(holder));
    return leftOut;
  }

  private partsOf(part: unknown): unknown[] {
    if (!isJsonObject(part)) return listOf(part);
    const parts = UNNAMED_KEYWORDS.map((keyword) => part[keyword]);
    const named = SUBSCHEMA_MAP_KEYWORDS.flatMap((keyword) => valuesOf(part[keyword]));
    return [this.targetOf(part['$ref']), ...parts, ...named].filter((inner) => typeof inner === 'object');
  }

  private targetOf(ref: unknown): unknown {
    return ref === '#' && !this.isWhole ? undefined : referredBy(this.root, ref);
  }

  private loopOf(schema: Json): number | undefined {
    if (!this.loops.has(schema)) this.readLoop(schema);
    return this.loops.get(schema);
  }

  /**
   * Reads the schema and every one it applies to the same value, each of them once (Tarjan's algorithm for strongly
   * connected components): definitions can all refer to each other.
   *
   * @returns The lowest number in `found` of a schema that this one leads back to
   */
  private readLoop(schema: Json): number {
    const number = this.found.size;
    this.found.set(schema, number);
    const position = this.open.push(schema) - 1;
    const others = SAME_VALUE_KEYWORDS.flatMap((keyword) => listOf(schema[keyword]));
    let lowest = number;
    for (const other of [this.targetOf(schema['$ref']), ...others]) {
      if (!isJsonObject(other) || this.loops.has(other)) continue;
      lowest = Math.min(lowest, this.found.get(other) ?? this.readLoop(other));
    }
    if (lowest === number) this.open.splice(position).forEach((member) => this.loops.set(member, number));
    return lowest;
  }
}
