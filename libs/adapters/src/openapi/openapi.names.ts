/** How names are read: by the APIs a request goes to, and in the schemas of a document. */

/** What separates the parts of a name: brackets, and to some APIs a dot too. */
const NAME_SEPARATORS = [/\]?\[|\]/, /\]?[[.]|\]/];
export const NAME_SEPARATOR = /[[\].]/;
const CONTROL = /\p{Cc}/u;
const NUL = '\u0000';

/**
 * What APIs read in place of a name with brackets: many leave out what follows a closed one (`ids[]x`), and to PHP one
 * that isn't closed is an underscore (`team[id`).
 */
function spellingsOf(name: string): string[] {
  const open = name.indexOf('[');
  if (open < 0) return [name];
  if (!name.includes(']', open)) {
    return open === 0 ? [name] : [name, `${name.slice(0, open)}_${name.slice(open + 1)}`, name.replaceAll('[', '_')];
  }
  const untilOther = /^[^[]*(?:\[[^\]]*\])+/.exec(name)?.[0] ?? name;
  return [...new Set([name, untilOther, name.replace(/\][^[\]]*(?=\[|$)/g, ']')])];
}

/** The parts APIs read in the name of a pair, for each way to separate them; the position in a list is none. */
function partsAsRead(text: string, isPosition = (part: string): boolean => /^\d*$/.test(part)): string[][] {
  return spellingsOf(text).flatMap((name) => partsOf(name, isPosition));
}

function partsOf(name: string, isPosition: (part: string) => boolean): string[][] {
  if (!NAME_SEPARATOR.test(name)) return [[partAsRead(name)]];
  const inner = name.replace(/^[[\].]+/, '').replace(/\]$/, '');
  return NAME_SEPARATORS.map((separator) =>
    inner
      .split(separator, 32)
      .map(partAsRead)
      .filter((part, index) => index === 0 || !isPosition(part)),
  );
}

function partAsRead(part: string): string {
  return part.trim().replace(/[. ]/g, '_').toUpperCase().toLowerCase();
}

/**
 * A test for the names that some API reads as one of these, as a part of it, or as what it is a part of. APIs that end
 * a name at a NUL character are always among them.
 *
 * @param endAtControls - Whether an API can end a name at any other control character too, or leave it out
 * @param asWhole - Whether a part of a name doesn't count, so that `size[min]` is not `size`
 */
export function namesReadAs(
  names: readonly string[],
  { endAtControls = true, asWhole = false } = {},
): (name: string) => boolean {
  const byFirstPart = new Map<string, string[][]>();
  for (const parts of names.flatMap((name) => partsAsRead(name))) {
    byFirstPart.set(parts[0], [...(byFirstPart.get(parts[0]) ?? []), parts]);
  }
  const isOne = (parts: string[]): boolean =>
    (byFirstPart.get(parts[0]) ?? []).some(
      (others) =>
        (!asWhole || parts.length === others.length) &&
        parts.every((part, index) => index >= others.length || part === others[index]),
    );
  return (name) => {
    if (!CONTROL.test(name)) return partsAsRead(name).some(isOne);
    const beforeNul = name.split(NUL, 1)[0];
    const withoutControls = [name, beforeNul].map((text) => text.replace(/\p{Cc}/gu, ''));
    const texts = [beforeNul, ...(endAtControls ? [name.split(CONTROL, 1)[0], ...withoutControls] : [])];
    return texts.some((text) => partsAsRead(text).some(isOne));
  };
}

/** Whether a name is that of a property of a `deepObject`, as APIs read it: `filter[size]` of `filter`. */
export function isNameWithin(name: string, object: string): boolean {
  const [objects, names] = [object, name].map((text) => partsAsRead(text, () => false));
  return names.some((parts) =>
    objects.some((whole) => whole.length < parts.length && whole.every((part, index) => part === parts[index])),
  );
}

/** Whether a schema names a property for every object, or for some; `unread` when it refers to one that isn't here. */
export type Naming = 'always' | 'some' | 'unread' | undefined;

export function isNaming(naming: Naming): boolean {
  return naming === 'always' || naming === 'some';
}

export function namingOf(schema: unknown, name: string): Naming {
  if (!isJsonObject(schema)) return undefined;
  const { properties, required, dependentRequired, dependentSchemas } = schema;
  if (isJsonObject(properties) && Object.hasOwn(properties, name)) return 'always';
  if (listOf(required).includes(name)) return 'always';

  const namingsOf = (parts: unknown[]): Naming[] => parts.map((part) => namingOf(part, name));
  const inEvery = namingsOf(listOf(schema['allOf']));
  // `null` beside an object, or a list of them, says nothing of the names of the object
  const variants = [schema['anyOf'], schema['oneOf']].map((parts) => namingsOf(listOf(parts).filter(takesObject)));
  const isInEachVariant = variants.some((parts) => parts.length > 0 && parts.every((naming) => naming === 'always'));
  if (inEvery.includes('always') || isInEachVariant) return 'always';
  const conditional = [schema['if'], schema['then'], schema['else'], ...valuesOf(dependentSchemas)];
  const found = [...inEvery, ...variants.flat(), ...namingsOf(conditional)];
  if (found.some(isNaming) || valuesOf(dependentRequired).some((names) => listOf(names).includes(name))) return 'some';
  return schema['$ref'] !== undefined || found.includes('unread') ? 'unread' : undefined;
}

/** Whether a schema requires a property, if only of some objects, or refers to one that isn't here and may do so. */
export function canRequire(schema: unknown, name: string): boolean {
  if (!isJsonObject(schema)) return false;
  const { $ref, required, dependentRequired, dependentSchemas, allOf, anyOf, oneOf } = schema;
  const names = [required, ...valuesOf(dependentRequired)].flatMap(listOf);
  const conditional = [schema['then'], schema['else'], ...valuesOf(dependentSchemas)];
  const parts = [...[allOf, anyOf, oneOf].flatMap(listOf), ...conditional];
  return $ref !== undefined || names.includes(name) || parts.some((part) => canRequire(part, name));
}

/** The names a schema requires, if only of some objects. What it refers to is not read. */
export function requiredNamesOf(schema: unknown): string[] {
  if (!isJsonObject(schema)) return [];
  const { required, dependentRequired, dependentSchemas, allOf, anyOf, oneOf } = schema;
  const conditional = [schema['then'], schema['else'], ...valuesOf(dependentSchemas)];
  const parts = [...[allOf, anyOf, oneOf].flatMap(listOf), ...conditional];
  return [...[required, ...valuesOf(dependentRequired)].flatMap(listOf).map(String), ...parts.flatMap(requiredNamesOf)];
}

/** The values the document gives a property of an object: its own default, and what a default for the object has. */
export function defaultsOf(schema: unknown, name: string): unknown[] {
  if (!isJsonObject(schema)) return [];
  const { default: ofObject, properties, allOf, anyOf, oneOf } = schema;
  const property = isJsonObject(properties) && Object.hasOwn(properties, name) ? properties[name] : undefined;
  return [
    ...(isJsonObject(ofObject) && Object.hasOwn(ofObject, name) ? [ofObject[name]] : []),
    ...(isJsonObject(property) && property['default'] !== undefined ? [property['default']] : []),
    ...[allOf, anyOf, oneOf].flatMap(listOf).flatMap((part) => defaultsOf(part, name)),
  ];
}

/** Whether some object fits a schema, by what the schema says of types and values. */
export function takesObject(schema: unknown): boolean {
  if (!isJsonObject(schema)) return schema !== false;
  const { type, allOf, anyOf, oneOf } = schema;
  if (type !== undefined && ![type].flat().includes('object')) return false;
  const values = Object.hasOwn(schema, 'const') ? [schema['const']] : schema['enum'];
  if (Array.isArray(values) && !values.some(isJsonObject)) return false;
  return listOf(allOf).every(takesObject) && variantsOf(anyOf, oneOf).every((variants) => variants.some(takesObject));
}

export function variantsOf(...keywords: unknown[]): unknown[][] {
  return keywords.map(listOf).filter((variants) => variants.length > 0);
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function valuesOf(value: unknown): unknown[] {
  return isJsonObject(value) ? Object.values(value) : [];
}

export function withoutProperties(object: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  const dropped = new Set(names);
  return Object.fromEntries(Object.entries(object).filter(([name]) => !dropped.has(name)));
}

const MAX_NAME_LENGTH = 100;

/** A name of the document as a log line shows it. */
export function shortened(name: string): string {
  return name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH)}...` : name;
}
