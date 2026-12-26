import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { escapeControlCharacters } from '@frontmcp/utils';

import type {
  ExtendedToolMetadata,
  InjectedPlace,
  InputTransform,
  PairName,
  ToolInputTransform,
} from './openapi.types';
import { isGiven, queryCollision, sendsPropertyNames } from './openapi.utils';

type JsonObject = Record<string, unknown>;

/** The transforms for every tool. One for a credential of some of them is marked: it fills no other field in the rest. */
export function withCredentialsMarked(
  tools: readonly McpOpenAPITool[],
  transforms: readonly InputTransform[],
): ToolInputTransform[] {
  return transforms.map((transform) => {
    const { inputKey } = transform;
    if (!tools.some((tool) => isCredentialInput(tool, inputKey))) return transform;
    return { inputKey, isCredential: true, inject: (context) => transform.inject(context) };
  });
}

/** The transforms of a tool, each with the places its value goes to when these are more than the input it names. */
export function transformsOfTool(
  tool: McpOpenAPITool,
  transforms: readonly ToolInputTransform[],
): ToolInputTransform[] {
  const isForCredential = ({ inputKey, isCredential }: ToolInputTransform): boolean =>
    isCredential === true || isCredentialInput(tool, inputKey);
  const named = new Set(transforms.map(({ inputKey }) => inputKey));
  const injected = new Set(transforms.flatMap(({ inputKey }) => inputsOf(tool, inputKey, named)));
  const filled = new Set(transforms.filter((transform) => !isForCredential(transform)).map(({ inputKey }) => inputKey));
  return transforms.map((transform) => {
    const { inputKey } = transform;
    const isCredential = isForCredential(transform);
    const places = placesOf(tool, inputKey, { named, injected, filled, isCredential });
    if (places.length === 1) return transform;
    return { inputKey, places, isCredential, inject: (context) => transform.inject(context) };
  });
}

/** What the places of a name depend on: the other transforms of the tool, and what the value is for. */
interface PlacesOptions {
  /** The inputs a transform names: each is filled by that one alone. */
  named?: ReadonlySet<string>;
  /** Every input the server fills. */
  injected?: ReadonlySet<string>;
  /** The names whose values go to every place. */
  filled?: ReadonlySet<string>;
  /** Whether the value is for a credential, here or in another tool: it goes to the input of its name alone. */
  isCredential?: boolean;
}

/**
 * The places of a tool's request an injected value is for: every parameter and top-level body field of its name. In an
 * object that is one input, a property of that name is the server's too, whether or not the document names it.
 */
export function placesOf(tool: McpOpenAPITool, name: string, options: PlacesOptions = {}): InjectedPlace[] {
  const { named = new Set([name]), filled = named, isCredential = isCredentialInput(tool, name) } = options;
  const { injected = new Set(inputsOf(tool, name, named)) } = options;
  const inputKeys = inputsOf(tool, name, named);
  const inputs = inputKeys.map((inputKey): InjectedPlace => {
    const isOwn = inputKey === name;
    return {
      inputKey,
      fill: isOwn || !isCredential ? 'always' : 'never',
      isNamed: !isOwn || inputSchemaOf(tool, name) !== undefined,
    };
  });

  const parameters = tool.mapper.filter((entry) => !entry.security && !isWhole(entry));
  const credentials = tool.mapper.filter(
    ({ inputKey, security }) => security && inputKey === name && isCredentialInput(tool, name),
  );
  const objects = tool.mapper
    .filter((entry) => !entry.security && !injected.has(entry.inputKey))
    .flatMap((entry) => objectsOf(tool, entry))
    .filter((object) => canSend(object, name))
    .map((object) => ({ object, naming: namingOf(object.schema, propertyOf(object, name)) }));
  const isInDocument =
    parameters.some((entry) => hasName(entry, name)) || objects.some(({ naming }) => isNaming(naming));
  // `filter: { size }` stays the caller's where the document has no `filter[size]`
  const objectsOfName = objects.filter(({ object }) => object.prefix === undefined || isInDocument);

  const properties = objectsOfName.flatMap(({ object, naming }): InjectedPlace[] => {
    const beside = [...parameters, ...credentials].filter(
      (other) => other !== object.entry && isSentBeside(other, object.entry),
    );
    const isRefused = (key: string): boolean =>
      credentials.some((other) => other.key === key && beside.includes(other));
    const isSentAlready = beside.some(({ key }) => key === name);
    const fill = isSentAlready || isCredential || !isInDocument ? 'never' : naming === 'always' ? 'always' : 'ifSent';
    // An input that was split is injected under another name than it is sent with
    const sentNames = beside
      .filter(({ inputKey, key }) => inputKeys.includes(inputKey) && key !== name && canSend(object, key))
      .map(({ key }) => placeIn(object, key, { fill: 'never', isRefused: isRefused(key), isSent: true }));
    const own: NameInObject = { fill, isNamed: isNaming(naming), isRefused: isRefused(name), isSent: isInDocument };
    const isMade = fill === 'always' && canBeMade(tool, object, filled);
    return [{ ...placeIn(object, name, own), ...(isMade && { isMade }) }, ...sentNames];
  });
  return [...inputs, ...properties];
}

/** An input whose properties are sent as names of their own. */
interface SentObject {
  entry: ParameterMapper;
  /** What stands before each property in its name: the `filter` of `filter[size]`, in a `deepObject`. */
  prefix?: string;
  schema: unknown;
}

/** The object an entry of the mapper is, when it sends its properties as names. */
function objectsOf(tool: McpOpenAPITool, entry: ParameterMapper): SentObject[] {
  const prefix = entry.type === 'query' && entry.style === 'deepObject' ? entry.key : undefined;
  if (!isWhole(entry) && prefix === undefined && !sendsPropertyNames(entry)) return [];
  return [{ entry, prefix, schema: inputSchemaOf(tool, entry.inputKey) }];
}

/** The property of an object that is sent under the name. */
function propertyOf({ prefix }: SentObject, name: string): string {
  const isWithin = prefix !== undefined && name.startsWith(`${prefix}[`) && name.endsWith(']');
  return isWithin ? name.slice(prefix.length + 1, -1) : name;
}

/** Whether a property of the object can be sent under the name. In a `deepObject` each name begins with its own. */
function canSend({ prefix }: SentObject, name: string): boolean {
  return prefix === undefined || isNameWithin(name, prefix);
}

interface NameInObject {
  fill: InjectedPlace['fill'];
  isNamed?: boolean;
  isRefused: boolean;
  /** Whether the document has a parameter, a field or a credential of the name. */
  isSent: boolean;
}

function placeIn(object: SentObject, name: string, how: NameInObject): InjectedPlace {
  const { fill, isNamed = false, isRefused, isSent } = how;
  const { entry, prefix, schema } = object;
  const property = propertyOf(object, name);
  const isOther = (other: string): boolean => isNaming(namingOf(schema, other));
  const isSame = namesReadAs([name], { endAtControls: isSent || isRefused });
  const place: InjectedPlace = {
    inputKey: entry.inputKey,
    property,
    sentIn: entry.type,
    fill,
    isNamed: isNamed && !isRefused,
    ...(isRefused && { refusedFor: name }),
    // Without `page.size` in the document, `page` and `page[size]` are names of the caller
    ...(isSentAsPairs(entry) &&
      (isSent || isRefused || !NAME_SEPARATOR.test(name)) && {
        pair: { name, prefix, isReadAs: (other: string) => isSame(nameIn(prefix, other)) && !isOther(other) },
      }),
  };
  if (!isJsonObject(schema)) return place;
  const isListed = namingOf(withoutOwnNames(schema), property) !== undefined;
  return { ...place, isListed, ...(isJsonObject(schema['default']) && { default: schema['default'] }) };
}

/** Whether an object the caller can leave out is one the document takes with the server's values alone. */
function canBeMade({ metadata }: McpOpenAPITool, object: SentObject, filled: ReadonlySet<string>): boolean {
  const { entry, schema } = object;
  // `fetch` sends no body with GET and HEAD
  if (entry.required || (entry.type === 'body' && /^(?:get|head)$/i.test(metadata.method))) return false;
  const names = [...filled].map((name) => propertyOf(object, name));
  return takesProperties(schema, [...names, ...defaultNames(schema)]);
}

function defaultNames(schema: unknown): string[] {
  return isJsonObject(schema) && isJsonObject(schema['default']) ? Object.keys(schema['default']) : [];
}

/** The name a property of an object is sent with. */
function nameIn(prefix: string | undefined, property: string): string {
  return prefix === undefined ? property : `${prefix}[${property}]`;
}

/** The input of the name, and those made of a parameter or body field of that name. */
function inputsOf(tool: McpOpenAPITool, name: string, named: ReadonlySet<string>): string[] {
  const made = tool.mapper.filter(
    (entry) => !entry.security && !isWhole(entry) && hasName(entry, name) && !named.has(entry.inputKey),
  );
  return [...new Set([name, ...made.map(({ inputKey }) => inputKey)])];
}

/** HTTP compares the names of headers without case; every other name is exact. */
function hasName({ type, key }: ParameterMapper, name: string): boolean {
  return type === 'header' ? key.toLowerCase() === name.toLowerCase() : key === name;
}

/** Whether one input is the whole body, or the whole query: its properties are the names, not its own key. */
function isWhole({ wholeBody, wholeQuery }: ParameterMapper): boolean {
  return wholeBody === true || wholeQuery === true;
}

/** Whether the name is the input of a security scheme. The mapper has an entry for a scheme that is no input, too. */
function isCredentialInput(tool: McpOpenAPITool, name: string): boolean {
  const entries = tool.mapper.filter(({ inputKey }) => inputKey === name);
  return entries.length > 0 && entries.every(({ security }) => security) && inputSchemaOf(tool, name) !== undefined;
}

/** Whether each property of an object is a pair of its own, whose name some APIs read in more than one way. */
function isSentAsPairs({ type, wholeQuery, serialization }: ParameterMapper): boolean {
  if (wholeQuery) return !/\bjson\b/i.test(serialization?.contentType ?? '');
  return type !== 'body'; // This line sends every body as JSON
}

/** What separates the parts of a name: brackets, and to some APIs a dot too. */
const NAME_SEPARATORS = [/\]?\[|\]/, /\]?[[.]|\]/];
const NAME_SEPARATOR = /[[\].]/;
const CONTROL = /\p{Cc}/u;
const NUL = '\u0000';

/** The parts APIs read in the name of a pair, for each way to separate them; the position in a list is none. */
function partsAsRead(name: string, isPosition = (part: string): boolean => /^\d*$/.test(part)): string[][] {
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
 */
function namesReadAs(names: readonly string[], { endAtControls = true } = {}): (name: string) => boolean {
  const byFirstPart = new Map<string, string[][]>();
  for (const parts of names.flatMap((name) => partsAsRead(name))) {
    byFirstPart.set(parts[0], [...(byFirstPart.get(parts[0]) ?? []), parts]);
  }
  const isOne = (parts: string[]): boolean =>
    (byFirstPart.get(parts[0]) ?? []).some((others) =>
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
function isNameWithin(name: string, object: string): boolean {
  const [objects, names] = [object, name].map((text) => partsAsRead(text, () => false));
  return names.some((parts) =>
    objects.some((whole) => whole.length < parts.length && whole.every((part, index) => part === parts[index])),
  );
}

/** Whether a parameter is sent with its name in the same place as the properties of an object. */
function isSentBeside({ type }: ParameterMapper, object: ParameterMapper): boolean {
  return type !== 'body' && type === object.type;
}

function inputSchemaOf(tool: Pick<McpOpenAPITool, 'inputSchema'>, inputKey: string): unknown {
  return valueOf(tool.inputSchema?.properties, inputKey);
}

/** Whether a schema names a property for every object, or for some; `unread` when it refers to one that isn't here. */
type Naming = 'always' | 'some' | 'unread' | undefined;

function isNaming(naming: Naming): boolean {
  return naming === 'always' || naming === 'some';
}

function namingOf(schema: unknown, name: string): Naming {
  if (!isJsonObject(schema)) return undefined;
  const { properties, required, dependentRequired, dependentSchemas } = schema;
  if (isJsonObject(properties) && Object.hasOwn(properties, name)) return 'always';
  if (listOf(required).includes(name)) return 'always';

  const inEvery = listOf(schema['allOf']).map((part) => namingOf(part, name));
  if (inEvery.includes('always')) return 'always';
  const conditional = [schema['if'], schema['then'], schema['else'], ...valuesOf(dependentSchemas)];
  const inSome = [...listOf(schema['anyOf']), ...listOf(schema['oneOf']), ...conditional];
  const found = [...inEvery, ...inSome.map((part) => namingOf(part, name))];
  if (found.some(isNaming) || valuesOf(dependentRequired).some((names) => listOf(names).includes(name))) return 'some';
  return schema['$ref'] !== undefined || found.includes('unread') ? 'unread' : undefined;
}

/** Whether a schema takes an object, and requires no other property in it. */
function takesProperties(schema: unknown, names: readonly string[]): boolean {
  if (!isJsonObject(schema)) return schema !== false;
  const { type, required, $ref, allOf, anyOf, oneOf } = schema;
  if ($ref !== undefined || (type !== undefined && ![type].flat().includes('object'))) return false;
  const takes = (part: unknown): boolean => takesProperties(part, names);
  return (
    listOf(required).every((name) => names.includes(String(name))) &&
    listOf(allOf).every(takes) &&
    [listOf(anyOf), listOf(oneOf)].every((variants) => variants.length === 0 || variants.some(takes))
  );
}

/** Whether the items of a list name the property. */
function itemsName(schema: unknown, name: string): boolean {
  if (!isJsonObject(schema)) return false;
  const parts = ['allOf', 'anyOf', 'oneOf'].flatMap((keyword) => listOf(schema[keyword]));
  return isNaming(namingOf(schema['items'], name)) || parts.some((part) => itemsName(part, name));
}

/** The tool's input schema without the inputs, and without the properties the server alone fills. */
export function schemaWithoutInjected(tool: McpOpenAPITool, transforms: readonly ToolInputTransform[]): JsonObject {
  const places = transforms.flatMap(placesOfTransform);
  const inputKeys = new Set(places.flatMap(({ inputKey, property }) => (property === undefined ? [inputKey] : [])));
  const schema = withoutInputs(tool, inputKeys);
  const properties = { ...(schema['properties'] as JsonObject) };
  for (const { inputKey, property, refusedFor, isListed } of places) {
    const input = valueOf(properties, inputKey);
    if (property === undefined || refusedFor !== undefined || !isJsonObject(input)) continue;
    // Part of a schema can still ask for the property: then all of it stays, and the caller's value is replaced
    const listed = isListed ? { ...input } : withoutNames(input, (name) => name !== property);
    if (isJsonObject(listed['default'])) listed['default'] = withoutProperties(listed['default'], [property]);
    properties[inputKey] = listed;
  }
  return { ...schema, properties };
}

/** The tool's input schema without the inputs. */
export function withoutInputs(tool: McpOpenAPITool, inputKeys: ReadonlySet<string>): JsonObject {
  const schema = (tool.inputSchema ?? {}) as JsonObject;
  return { properties: {}, ...withoutNames(schema, (key) => !inputKeys.has(key)) };
}

/** A copy of a schema whose own `properties` and `required` have only the names kept; it has no empty `required`. */
function withoutNames({ properties, required, ...schema }: JsonObject, isKept: (name: string) => boolean): JsonObject {
  const stillRequired = listOf(required).filter((name) => isKept(String(name)));
  return {
    ...schema,
    ...(isJsonObject(properties) && {
      properties: Object.fromEntries(Object.entries(properties).filter(([name]) => isKept(name))),
    }),
    ...(stillRequired.length > 0 && { required: stillRequired }),
  };
}

function withoutOwnNames({ properties: _properties, required: _required, ...schema }: JsonObject): JsonObject {
  return schema;
}

/** The places a transform's value goes to; without any, the input it names. */
export function placesOfTransform({ inputKey, places }: ToolInputTransform): InjectedPlace[] {
  return places ?? [{ inputKey, fill: 'always', isNamed: true }];
}

/**
 * The caller's arguments, with the document's default for a required object they leave out, as the request is sent with
 * it: the server fills that one too.
 */
export function withObjectDefaults(
  tool: McpOpenAPITool,
  input: JsonObject,
  places: readonly InjectedPlace[],
): JsonObject {
  const leftOut = new Set(
    tool.mapper.filter((entry) => entry.required && !isGiven(entry, input)).map(({ inputKey }) => inputKey),
  );
  const defaults = places.flatMap(({ inputKey, default: value }) =>
    value !== undefined && leftOut.has(inputKey) ? [[inputKey, value]] : [],
  );
  return { ...input, ...Object.fromEntries(defaults) };
}

/** For each place in an object of the caller, the names in it that are the server's to fill. */
export type TakenNames = ReadonlyMap<InjectedPlace, readonly string[]>;

/** Looks up the names of the places in the caller's arguments, and in the defaults they are sent with. */
export function takenNames(tool: McpOpenAPITool, input: unknown, places: readonly InjectedPlace[]): TakenNames {
  const taken = new Map<InjectedPlace, string[]>();
  if (!isJsonObject(input) || places.length === 0) return taken;
  const sent = withObjectDefaults(tool, input, places);
  const inPairs = new Map<string, [InjectedPlace, PairName][]>();
  for (const place of places) {
    const object = objectAt(sent, place);
    if (place.property === undefined || object === undefined) continue;
    taken.set(place, Object.hasOwn(object, place.property) ? [place.property] : []);
    if (place.pair === undefined) continue;
    inPairs.set(place.inputKey, [...(inPairs.get(place.inputKey) ?? []), [place, place.pair]]);
  }

  // An object can have any number of names: each is read once for all places in it
  for (const ofObject of inPairs.values()) {
    const [[first, { prefix }]] = ofObject;
    const isForPlace = namesReadAs(ofObject.map(([, { name }]) => name));
    for (const name of Object.keys(objectAt(sent, first) ?? {})) {
      if (!isForPlace(nameIn(prefix, name))) continue;
      for (const [place, { isReadAs }] of ofObject) {
        if (name !== place.property && isReadAs(name)) taken.get(place)?.push(name);
      }
    }
  }
  return taken;
}

/**
 * Checks that no object of the caller has the name of a credential that is sent beside it.
 *
 * @throws Error when one has
 */
export function assertNoneRefused(tool: McpOpenAPITool, input: JsonObject, taken: TakenNames): void {
  for (const [place, names] of taken) {
    if (place.refusedFor === undefined || names.length === 0 || objectAt(input, place) === undefined) continue;
    throw queryCollision(tool, place.refusedFor);
  }
}

/** The caller's arguments without the values the server fills. */
export function withoutInjected<T>(input: T, places: readonly InjectedPlace[], taken: TakenNames): T {
  if (places.length === 0 || !isJsonObject(input)) return input;
  const inputKeys = new Set(places.filter(({ property }) => property === undefined).map(({ inputKey }) => inputKey));
  const kept: JsonObject = Object.fromEntries(Object.entries(input).filter(([key]) => !inputKeys.has(key)));
  for (const place of places) {
    const names = taken.get(place) ?? [];
    const object = objectAt(kept, place);
    if (names.length === 0 || place.refusedFor !== undefined || object === undefined) continue;
    kept[place.inputKey] = withoutProperties(object, names);
  }
  return kept as T;
}

/** The object a place is in, where the arguments have one. */
function objectAt(input: JsonObject, { inputKey }: InjectedPlace): JsonObject | undefined {
  const object = valueOf(input, inputKey);
  return isJsonObject(object) ? object : undefined;
}

/** The object the server makes where the caller sends none: what the document says for one that is left out. */
function madeObject(tool: McpOpenAPITool, input: JsonObject, place: InjectedPlace): JsonObject | undefined {
  const { inputKey, isMade, default: byDefault } = place;
  const isLeftOut = tool.mapper.some((entry) => entry.inputKey === inputKey && !isGiven(entry, input));
  return isMade && isLeftOut ? { ...byDefault } : undefined;
}

/**
 * Sets an injected value in its places.
 *
 * @param input - The arguments, without the values the server fills
 * @param taken - The names of the places in the arguments as the caller sent them
 */
export function setInjected(
  tool: McpOpenAPITool,
  input: JsonObject,
  taken: TakenNames,
  places: readonly InjectedPlace[],
  value: unknown,
): void {
  const filled = new Set<InjectedPlace['sentIn']>();
  for (const place of places) {
    const { inputKey, property, sentIn, fill } = place;
    if (fill === 'never') continue;
    if (property === undefined) {
      input[inputKey] = value;
      continue;
    }
    // Two objects that both have the name are sent as one set of names
    if (filled.has(sentIn) || (fill === 'ifSent' && !taken.get(place)?.length)) continue;
    const object = objectAt(input, place) ?? madeObject(tool, input, place);
    if (object === undefined) continue;
    input[inputKey] = { ...object, [property]: value };
    filled.add(sentIn);
  }
}

/** What a log line shows of a list of the document's names, and of one name. */
const MAX_NAMES_SHOWN = 10;
const MAX_NAME_LENGTH = 100;

/** What the log says at startup of values that go to another place than the input their transform names, or to none. */
export function linesOfPlaces(tools: readonly McpOpenAPITool[]): string[] {
  const filled = new Map<string, string[]>();
  const inLists = new Map<string, string[]>();
  const withheld = new Map<string, string[]>();
  for (const tool of tools) {
    const add = (lines: Map<string, string[]>, key: string, places: string[]): void => {
      if (places.length === 0) return;
      lines.set(key, [...(lines.get(key) ?? []), `${shortened(tool.name)}: ${someOf(places.map(shortened), ', ')}`]);
    };
    const { adapter } = tool.metadata as ExtendedToolMetadata;
    const transforms = new Map((adapter?.inputTransforms ?? []).map((transform) => [transform.inputKey, transform]));
    for (const [key, transform] of transforms) {
      const places = placesOfTransform(transform).filter(({ isNamed }) => isNamed);
      const sent = places.filter(({ fill }) => fill !== 'never').map(textOfPlace);
      const notSent = places.filter(({ fill }) => fill === 'never').map(textOfPlace);
      const lists = tool.mapper.filter(
        (entry) => entry.wholeBody && itemsName(inputSchemaOf(tool, entry.inputKey), key),
      );
      if (sent.some((place) => place !== key)) add(filled, key, sent);
      if (transform.isCredential) add(withheld, key, notSent);
      add(
        inLists,
        key,
        lists.map(({ inputKey }) => inputKey),
      );
    }
  }

  const lineOf = (text: string, places: Map<string, string[]>): string[] => {
    const keys = [...places].map(([key, inTools]) => `'${shortened(key)}' (${someOf(inTools, '; ')})`);
    return keys.length === 0 ? [] : [escapeControlCharacters(`inputTransforms: ${text}: ${someOf(keys, ', ')}`)];
  };
  return [
    ...lineOf('an injected value fills every parameter and top-level body field of its name', filled),
    ...lineOf('an injected value is NOT filled in the items of a body that is a list, set it with bodyMapper', inLists),
    ...lineOf(
      'the value injected for a credential is not sent in a parameter or body field of its name, which the tool does ' +
        'not list; fill one with a transform for its own input',
      withheld,
    ),
  ];
}

function textOfPlace({ inputKey, property }: InjectedPlace): string {
  return property === undefined ? inputKey : `${inputKey}.${property}`;
}

function someOf(texts: string[], separator: string): string {
  const more = texts.length - MAX_NAMES_SHOWN;
  return [...texts.slice(0, MAX_NAMES_SHOWN), ...(more > 0 ? [`and ${more} more`] : [])].join(separator);
}

/** A name of the document as a log line shows it. */
export function shortened(name: string): string {
  return name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH)}...` : name;
}

function withoutProperties(object: JsonObject, names: readonly string[]): JsonObject {
  const dropped = new Set(names);
  return Object.fromEntries(Object.entries(object).filter(([name]) => !dropped.has(name)));
}

/** The value of an object's own property. */
function valueOf(object: unknown, property: string): unknown {
  return isJsonObject(object) && Object.hasOwn(object, property) ? object[property] : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function valuesOf(value: unknown): unknown[] {
  return isJsonObject(value) ? Object.values(value) : [];
}
