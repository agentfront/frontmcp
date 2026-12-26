import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { escapeControlCharacters } from '@frontmcp/utils';

import {
  placesOfTransform,
  type InjectedPlace,
  type OnLeftOut,
  type PairName,
  type ToolInputTransform,
} from './openapi.injected-places';
import type { ExtendedToolMetadata, InputTransform } from './openapi.types';
import { buildRequest, isGiven, queryCollision, sendsPropertyNames } from './openapi.utils';

type JsonObject = Record<string, unknown>;

/** The transforms for every tool. One for a credential of some of them is marked: the rest get it in one input at most. */
export function withCredentialsMarked(
  tools: readonly McpOpenAPITool[],
  transforms: readonly InputTransform[],
): ToolInputTransform[] {
  return transforms.map((transform) => {
    const { inputKey } = transform;
    if (!tools.some((tool) => isCredentialInput(tool, inputKey))) return transform;
    return { inputKey, isCredentialElsewhere: true, inject: (context) => transform.inject(context) };
  });
}

/** The transforms of a tool, each with the places its value goes to when these are more than the input it names. */
export function transformsOfTool(
  tool: McpOpenAPITool,
  transforms: readonly ToolInputTransform[],
): ToolInputTransform[] {
  const isOwnAlone = ({ inputKey, isCredentialElsewhere = false }: ToolInputTransform): boolean =>
    isCredentialElsewhere && !isCredentialInput(tool, inputKey);
  const named = new Set(transforms.map(({ inputKey }) => inputKey));
  const injected = new Set(
    transforms.flatMap((transform) =>
      isOwnAlone(transform) ? [transform.inputKey] : inputsOf(tool, transform.inputKey, named).filled,
    ),
  );
  return transforms.map((transform) => {
    const { inputKey } = transform;
    const isCredential = isCredentialInput(tool, inputKey);
    const isAlone = isOwnAlone(transform);
    const { places, callers } = placesFor(tool, inputKey, { named, injected, isAlone });
    const filled = new Set(places.map(keyOfPlace));
    const others = isAlone ? placesOf(tool, inputKey, { named }) : callers;
    const callersPlaces = others.filter((place) => place.isNamed && !filled.has(keyOfPlace(place)));
    if (places.length === 1 && places[0].fill === 'always' && callersPlaces.length === 0) return transform;
    return { inputKey, places, isCredential, callersPlaces, inject: (context) => transform.inject(context) };
  });
}

function keyOfPlace({ inputKey, property }: InjectedPlace): string {
  return JSON.stringify([inputKey, property]);
}

/** What the places of a name depend on: the other transforms of the tool, and what the value is for. */
interface PlacesOptions {
  /** The inputs a transform names: each is filled by that one alone. */
  named?: ReadonlySet<string>;
  /** Every input the server fills. */
  injected?: ReadonlySet<string>;
  /** Whether the value goes to the input of that very name alone, and the other places of the name are the caller's. */
  isAlone?: boolean;
}

/**
 * The places of a tool's request an injected value is for: every parameter and top-level body field of its name. In an
 * object that is one input, a property of that name is the server's too, whether or not the document names it.
 */
export function placesOf(tool: McpOpenAPITool, name: string, options: PlacesOptions = {}): InjectedPlace[] {
  return placesFor(tool, name, options).places;
}

/** The places of a name, and beside a credential of that name the ones the document requires: these are the caller's. */
function placesFor(
  tool: McpOpenAPITool,
  name: string,
  options: PlacesOptions,
): Record<'places' | 'callers', InjectedPlace[]> {
  const { named = new Set([name]), isAlone = false } = options;
  const { filled, required } = inputsOf(tool, name, named);
  const inputKeys = isAlone ? [name] : filled;
  const { injected = new Set(inputKeys) } = options;
  const isCredential = isCredentialInput(tool, name);
  const credentials = isCredential ? tool.mapper.filter(({ inputKey }) => inputKey === name) : [];
  const parameters = tool.mapper.filter((entry) => !entry.security && !isWhole(entry));
  const inputs = inputKeys.map((inputKey): InjectedPlace => {
    const isOwn = inputKey === name;
    const entries = parameters.filter((entry) => entry.inputKey === inputKey);
    const isBodyLess = entries.length > 0 && entries.every((entry) => entry.type === 'body') && !takesBody(tool);
    const isWithBody = !isOwn && entries.some((entry) => isInOptionalBody(tool, entry));
    const fill = isWithBody ? 'withBody' : 'always';
    const isRequired = entries.some(({ required }) => required);
    // The tool lists no such input, so the request finds no default for it
    const fallback = isRequired && !isOwn ? valueOf(inputSchemaOf(tool, inputKey), 'default') : undefined;
    return {
      inputKey,
      fill: isBodyLess || (isCredential && !isOwn) ? 'never' : fill,
      isNamed: !isOwn || inputSchemaOf(tool, name) !== undefined,
      isOptional: !isOwn && (!isRequired || fallback !== undefined),
      ...(fallback !== undefined && { fallback }),
    };
  });

  const objects = tool.mapper
    .filter((entry) => !entry.security && !injected.has(entry.inputKey))
    .flatMap((entry) => objectsOf(tool, entry))
    .filter((object) => canSend(object, name))
    .map((object) => ({ object, naming: namingOf(object.schema, propertyOf(object, name)) }));
  const isInDocument =
    parameters.some((entry) => hasName(entry, name)) || objects.some(({ naming }) => isNaming(naming));
  // `filter: { size }` stays the caller's where the document has no `filter[size]`
  const objectsOfName = objects.filter(({ object: { entry, prefix } }) => {
    const isBesideOwn = parameters.some((other) => other.inputKey === name && isSentBeside(other, entry));
    return (prefix === undefined || isInDocument) && (!isAlone || isBesideOwn);
  });

  const callers = isAlone
    ? []
    : required.map((inputKey): InjectedPlace => ({ inputKey, fill: 'never', isNamed: true }));
  const properties = objectsOfName.flatMap(({ object, naming }): InjectedPlace[] => {
    const beside = [...parameters, ...credentials].filter(
      (other) => other !== object.entry && isSentBeside(other, object.entry),
    );
    const isRefused = (key: string): boolean =>
      credentials.some((other) => other.key === key && beside.includes(other));
    // The request has a credential under its name also where it is no input
    const keys = tool.mapper.filter((other) => other.security && isSentBeside(other, object.entry));
    const isSentAlready = [...beside, ...keys].some(({ key }) => key === name);
    const isWithheld = isSentAlready || isCredential || !isInDocument;
    const fill = isWithheld ? 'never' : naming === 'always' ? 'always' : 'ifSent';
    // An input that was split is injected under another name than it is sent with
    const sentNames = beside
      .filter(({ inputKey, key }) => inputKeys.includes(inputKey) && key !== name && canSend(object, key))
      .map(({ key }) => placeIn(object, key, { fill: 'never', isRefused: isRefused(key), isSent: true }));
    const own: NameInObject = { fill, isNamed: isNaming(naming), isRefused: isRefused(name), isSent: isInDocument };
    const isFreeForm = !isNaming(naming) && !own.isRefused && takesAnyName(object.schema);
    // Without a parameter of the name beside it, the property is the caller's when the value goes to one input alone
    if (isAlone && !isSentAlready) return sentNames;
    if (isCredential && !own.isRefused && canRequire(object.schema, propertyOf(object, name))) {
      callers.push(placeIn(object, name, own));
      return sentNames;
    }
    return [{ ...placeIn(object, name, own), isFreeForm, takesAlone: madeWith(tool, object) }, ...sentNames];
  });
  return { places: [...inputs, ...properties], callers };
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
    isOptional: true,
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

/** Which properties the document takes an object with that the caller leaves out. */
function madeWith(tool: McpOpenAPITool, { entry, schema }: SentObject): InjectedPlace['takesAlone'] {
  if (entry.required || (entry.type === 'body' && !takesBody(tool))) return undefined;
  return (names) => takesProperties(schema, names);
}

/** Whether the request has a body: `fetch` sends none with GET and HEAD. */
function takesBody({ metadata }: McpOpenAPITool): boolean {
  return !/^(?:get|head)$/i.test(metadata.method);
}

/** Whether an entry is one field of a body the request can be sent without. */
function isInOptionalBody(tool: McpOpenAPITool, { type, wholeBody }: ParameterMapper): boolean {
  return type === 'body' && !wholeBody && !fieldsOfBody(tool).some(isOfRequiredBody);
}

function isOfRequiredBody({ required, serialization }: ParameterMapper): boolean {
  return required === true || serialization?.requiredBody === true;
}

/** The entries of a body whose fields are inputs. */
function fieldsOfBody(tool: McpOpenAPITool): ParameterMapper[] {
  return tool.mapper.filter(({ type, wholeBody, security }) => type === 'body' && !wholeBody && !security);
}

/** The name a property of an object is sent with. */
function nameIn(prefix: string | undefined, property: string): string {
  return prefix === undefined ? property : `${prefix}[${property}]`;
}

/**
 * The input of the name, and those made of a parameter or body field of that name: the ones the server fills, and
 * beside a credential of that name the ones the document requires.
 */
function inputsOf(
  tool: McpOpenAPITool,
  name: string,
  named: ReadonlySet<string>,
): Record<'filled' | 'required', string[]> {
  const made = tool.mapper.filter(
    (entry) => !entry.security && !isWhole(entry) && hasName(entry, name) && !named.has(entry.inputKey),
  );
  const isCredential = isCredentialInput(tool, name);
  const isCallers = (entry: ParameterMapper): boolean => isCredential && canBeRequired(tool, entry);
  const keysOf = (entries: ParameterMapper[]): string[] => entries.map(({ inputKey }) => inputKey);
  return {
    filled: [...new Set([name, ...keysOf(made.filter((entry) => !isCallers(entry)))])],
    required: [...new Set(keysOf(made.filter(isCallers)))],
  };
}

/** Whether the document requires a parameter or field. Of a body that can be left out, the mapper doesn't tell. */
function canBeRequired(tool: McpOpenAPITool, entry: ParameterMapper): boolean {
  return entry.required === true || isInOptionalBody(tool, entry);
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

/**
 * What APIs read in place of a name with brackets: many leave out what follows a closed one (`ids[]x`), and to PHP one
 * that isn't closed is an underscore (`team[id`).
 */
function spellingsOf(name: string): string[] {
  const open = name.indexOf('[');
  if (open < 0) return [name];
  if (!name.includes(']', open)) return open === 0 ? [name] : [name, name.replace('[', '_'), name.replaceAll('[', '_')];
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
function canRequire(schema: unknown, name: string): boolean {
  if (!isJsonObject(schema)) return false;
  const { $ref, required, dependentRequired, dependentSchemas, allOf, anyOf, oneOf } = schema;
  const names = [required, ...valuesOf(dependentRequired)].flatMap(listOf);
  const conditional = [schema['then'], schema['else'], ...valuesOf(dependentSchemas)];
  const parts = [...[allOf, anyOf, oneOf].flatMap(listOf), ...conditional];
  return $ref !== undefined || names.includes(name) || parts.some((part) => canRequire(part, name));
}

/** Whether some object fits a schema, by what the schema says of types and values. */
function takesObject(schema: unknown): boolean {
  if (!isJsonObject(schema)) return schema !== false;
  const { type, allOf, anyOf, oneOf } = schema;
  if (type !== undefined && ![type].flat().includes('object')) return false;
  const values = Object.hasOwn(schema, 'const') ? [schema['const']] : schema['enum'];
  if (Array.isArray(values) && !values.some(isJsonObject)) return false;
  return listOf(allOf).every(takesObject) && variantsOf(anyOf, oneOf).every((variants) => variants.some(takesObject));
}

/** Whether a schema takes an object with these properties alone. */
function takesProperties(schema: unknown, names: readonly string[]): boolean {
  if (!isJsonObject(schema)) return schema !== false;
  const { $ref, required, minProperties, dependentRequired, dependentSchemas, allOf, anyOf, oneOf } = schema;
  if ($ref !== undefined || !takesObject(schema)) return false;
  if (typeof minProperties === 'number' && minProperties > new Set(names).size) return false;
  const needed = names.flatMap((name) => listOf(valueOf(dependentRequired, name)));
  const conditional = [schema['then'], schema['else'], ...names.map((name) => valueOf(dependentSchemas, name))];
  const takes = (part: unknown): boolean => takesProperties(part, names);
  return (
    [...listOf(required), ...needed].every((name) => names.includes(String(name))) &&
    [...listOf(allOf), ...conditional].every(takes) &&
    variantsOf(anyOf, oneOf).every((variants) => variants.some(takes))
  );
}

function variantsOf(...keywords: unknown[]): unknown[][] {
  return keywords.map(listOf).filter((variants) => variants.length > 0);
}

/** Whether a schema says that an object can have properties it doesn't name. */
function takesAnyName(schema: unknown): boolean {
  if (!isJsonObject(schema)) return schema !== false;
  const { properties, additionalProperties } = schema;
  if (additionalProperties !== undefined) return additionalProperties !== false;
  const parts = ['allOf', 'anyOf', 'oneOf'].flatMap((keyword) => listOf(schema[keyword]));
  return parts.length > 0 ? parts.some(takesAnyName) : properties === undefined && takesObject(schema);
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
  for (const { inputKey, property, refusedFor, isListed, fill } of places) {
    const input = valueOf(properties, inputKey);
    if (property === undefined || refusedFor !== undefined || !isJsonObject(input)) continue;
    properties[inputKey] = withoutListed(input, property, { isListed, isFilled: fill !== 'never' });
  }
  return { ...schema, properties };
}

/** An object's schema without a property that is none of the caller's. */
function withoutListed(
  schema: JsonObject,
  property: string,
  { isListed = false, isFilled }: { isListed?: boolean; isFilled: boolean },
): JsonObject {
  const { properties, minProperties } = schema;
  // Part of a schema can still ask for the property: then all of it stays, and the caller's value is replaced
  const listed = isListed ? { ...schema } : withoutNames(schema, (name) => name !== property);
  // The server gives it, so it is none of the properties a call has to have
  if (!isListed && isFilled && typeof minProperties === 'number' && valueOf(properties, property) !== undefined) {
    listed['minProperties'] = Math.max(0, minProperties - 1);
  }
  return withValuesChanged(listed, (value) => withoutProperties(value, [property]));
}

/** A copy of a schema with the objects changed that it shows as a value: its default and its examples. */
function withValuesChanged(schema: JsonObject, change: (value: JsonObject) => JsonObject): JsonObject {
  const changed = (value: unknown): unknown => (isJsonObject(value) ? change(value) : value);
  const { examples } = schema;
  return {
    ...schema,
    ...(Object.hasOwn(schema, 'default') && { default: changed(schema['default']) }),
    ...(Array.isArray(examples) && { examples: examples.map(changed) }),
  };
}

/** The tool's input schema without the inputs. */
export function withoutInputs(tool: McpOpenAPITool, inputKeys: ReadonlySet<string>): JsonObject {
  const schema = withoutNames((tool.inputSchema ?? {}) as JsonObject, (key) => !inputKeys.has(key));
  return isJsonObject(schema['properties']) ? schema : { ...schema, properties: {} };
}

/** A copy of a schema whose own `properties` and `required` have only the names kept, with its keys in their order. */
function withoutNames(schema: JsonObject, isKept: (name: string) => boolean): JsonObject {
  const { properties, required } = schema;
  return {
    ...schema,
    ...(isJsonObject(properties) && {
      properties: Object.fromEntries(Object.entries(properties).filter(([name]) => isKept(name))),
    }),
    ...(Array.isArray(required) && { required: required.filter((name) => isKept(String(name))) }),
  };
}

function withoutOwnNames({ properties: _properties, required: _required, ...schema }: JsonObject): JsonObject {
  return schema;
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

/**
 * The object the server makes where the caller sends none: what the document says for one that is left out, without the
 * names the server fills. None is made that the document or the request refuses.
 *
 * @param places - Every place of the tool
 */
function madeObject(
  tool: McpOpenAPITool,
  input: JsonObject,
  { inputKey, takesAlone, default: byDefault = {} }: InjectedPlace,
  filled: FilledProperties,
  places: readonly InjectedPlace[],
): JsonObject | undefined {
  if (!tool.mapper.some((entry) => entry.inputKey === inputKey && !isGiven(entry, input))) return undefined;
  const shown = { [inputKey]: byDefault };
  const made = withoutInjected(shown, places, takenNames(tool, shown, places))[inputKey];
  const ofServer = Object.fromEntries((filled.get(inputKey) ?? []).map((name) => [name, ANY_TEXT]));
  const isTaken = (object: JsonObject, beside?: JsonObject): boolean => {
    const whole = { ...object, ...ofServer };
    return takesAlone?.(Object.keys(whole)) === true && isSendable(tool, inputKey, whole, beside);
  };
  if (!isTaken(made)) return undefined;
  // What the call gives in another object goes before the default. No call keeps the server's value out with it
  return [made, {}].find((object) => isTaken(object, input)) ?? made;
}

/** An injected value, and the places it is for. */
export interface InjectedValue {
  places: readonly InjectedPlace[];
  value: unknown;
}

/** The properties the server has a value for, by the input they are in. */
type FilledProperties = ReadonlyMap<string, readonly string[]>;

function filledPropertiesOf(values: readonly InjectedValue[]): FilledProperties {
  const filled = new Map<string, string[]>();
  for (const { places } of values) {
    for (const { inputKey, property, fill } of places) {
      if (property === undefined || fill !== 'always') continue;
      filled.set(inputKey, [...(filled.get(inputKey) ?? []), property]);
    }
  }
  return filled;
}

/** Whether a value is sent in a place: no object has a property whose value is `null`. */
function canHold(tool: McpOpenAPITool, { inputKey, property, isOptional }: InjectedPlace, value: unknown): boolean {
  if (property !== undefined && value === null) return false;
  return !isOptional || isSendable(tool, inputKey, property === undefined ? value : { [property]: value });
}

function kindOf(value: unknown): string {
  if (Array.isArray(value)) return 'list';
  if (typeof value === 'object') return 'object';
  return typeof value === 'string' ? 'text' : 'value';
}

const ANY_TEXT = 'a';

/**
 * Whether the request takes a value for an input, and sends no part of it under the name of another parameter.
 *
 * @param beside - Other inputs of the call: the value is then sent under no name of these either
 */
function isSendable(tool: McpOpenAPITool, inputKey: string, value: unknown, beside: JsonObject = {}): boolean {
  const isOwn = (entry: ParameterMapper): boolean => entry.inputKey === inputKey && !entry.security;
  const own = tool.mapper.filter(isOwn);
  const isInQuery = own.some(({ type }) => type === 'query');
  const inQuery = tool.mapper.filter((entry) => isInQuery && entry.type === 'query' && !isOwn(entry));
  const keys = inQuery.filter(({ security }) => security).map(({ key }) => [key, ANY_TEXT]);
  const credentials = { headers: {}, query: Object.fromEntries(keys), cookies: {} };
  const metadata = { ...tool.metadata, servers: undefined, path: '/' };
  // A request is built for each place of a value, so it has the parameters with a value alone
  const namesOf = (entries: ParameterMapper[], input: JsonObject): Set<string> => {
    const mapper = entries.map((entry) => ({ ...entry, required: false }));
    const { url, body } = buildRequest({ ...tool, mapper, metadata }, input, credentials, 'http://localhost');
    JSON.stringify(body);
    return new Set([...new URL(url).searchParams.keys()].filter((name) => !Object.hasOwn(credentials.query, name)));
  };
  try {
    const names = namesOf(own, { [inputKey]: value });
    if (inQuery.some(({ key }) => names.has(key))) return false;
    const given = inQuery.filter((entry) => !entry.security && Object.hasOwn(beside, entry.inputKey));
    const others = namesOf(given, beside);
    return ![...names].some((name) => others.has(name));
  } catch {
    return false;
  }
}

/**
 * Sets the injected values in their places. For a value that is `undefined`, and for a property whose value is `null`,
 * nothing is sent.
 *
 * @param input - The arguments, without the values the server fills
 * @param taken - The names of the places in the arguments as the caller sent them
 * @param onLeftOut - Told of each value that the request can't carry in a place
 */
export function setInjected(
  tool: McpOpenAPITool,
  input: JsonObject,
  taken: TakenNames,
  values: readonly InjectedValue[],
  onLeftOut: OnLeftOut,
): void {
  const all = values.flatMap(({ places }) => places);
  // Asking the request takes time, and most places are objects or parameters in which nothing is set
  const isMeant = (place: InjectedPlace): boolean =>
    place.fill === 'ifSent' ? Boolean(taken.get(place)?.length) : place.fill !== 'never';
  const isHeld = (place: InjectedPlace, value: unknown): boolean => {
    const isSent = canHold(tool, place, value);
    if (!isSent && value !== null) {
      onLeftOut(place, `the injected ${kindOf(value)} is left out, because the request cannot carry it there`);
    }
    return isSent;
  };
  const given = values
    .filter(({ value }) => value !== undefined)
    .map(({ places, value }) => ({ value, places: places.filter((place) => isMeant(place) && isHeld(place, value)) }));
  const filled = filledPropertiesOf(given);
  const setWhere = (isNow: (fill: InjectedPlace['fill']) => boolean): void => {
    for (const { places, value } of given) {
      setValue(tool, input, taken, filled, { places: places.filter(({ fill }) => isNow(fill)), value }, all);
    }
  };
  setWhere((fill) => fill === 'always' || fill === 'ifSent');
  if (isBodySent(tool, input, given)) setWhere((fill) => fill === 'withBody');
  for (const { inputKey, fallback } of all) {
    if (fallback === undefined) continue;
    const isSet = tool.mapper.some((entry) => entry.inputKey === inputKey && isGiven(entry, input));
    if (!isSet) input[inputKey] = fallback;
  }
}

function setValue(
  tool: McpOpenAPITool,
  input: JsonObject,
  taken: TakenNames,
  filled: FilledProperties,
  { places, value }: InjectedValue,
  all: readonly InjectedPlace[],
): void {
  const sent = new Set<InjectedPlace['sentIn']>();
  for (const place of places) {
    const { inputKey, property, sentIn, fill } = place;
    if (property === undefined) {
      input[inputKey] = value;
      continue;
    }
    // Two objects that both have the name are sent as one set of names
    if (sent.has(sentIn)) continue;
    if (fill === 'ifSent' && !taken.get(place)?.length) continue;
    const object = objectAt(input, place) ?? madeObject(tool, input, place, filled, all);
    if (object === undefined) continue;
    input[inputKey] = { ...object, [property]: value };
    sent.add(sentIn);
  }
}

/**
 * Whether the request has the body whose fields are inputs: the call or another transform fills one of them, or the
 * server has a value for each. The fields the document requires in a body that can be left out are not known here.
 */
function isBodySent(tool: McpOpenAPITool, input: JsonObject, values: readonly InjectedValue[]): boolean {
  const withValue = new Set(
    values
      .filter(({ value }) => value !== null)
      .flatMap(({ places }) => places)
      .flatMap(({ inputKey, property, fill }) => (property === undefined && fill === 'withBody' ? [inputKey] : [])),
  );
  const fields = fieldsOfBody(tool);
  return fields.some((entry) => isGiven(entry, input)) || fields.every(({ inputKey }) => withValue.has(inputKey));
}

/** What a log line shows of a list of the document's names, and of one name. */
const MAX_NAMES_SHOWN = 10;
const MAX_NAME_LENGTH = 100;

/** What the log says at startup of values that go to another place than the input their transform names, or to none. */
export function linesOfPlaces(tools: readonly McpOpenAPITool[]): string[] {
  const filled = new Map<string, string[]>();
  const inLists = new Map<string, string[]>();
  const inSome = new Map<string, string[]>();
  const inFreeForm = new Map<string, string[]>();
  const withheld = new Map<string, string[]>();
  const required = new Map<string, string[]>();
  const callers = new Map<string, string[]>();
  for (const tool of tools) {
    const add = (lines: Map<string, string[]>, key: string, places: string[]): void => {
      if (places.length === 0) return;
      lines.set(key, [...(lines.get(key) ?? []), `${shortened(tool.name)}: ${someOf(places.map(shortened), ', ')}`]);
    };
    const { adapter } = tool.metadata as ExtendedToolMetadata;
    const configured: ToolInputTransform[] = adapter?.inputTransforms ?? [];
    const transforms = new Map(configured.map((transform) => [transform.inputKey, transform]));
    for (const [key, transform] of transforms) {
      const places = placesOfTransform(transform);
      const textsWhere = (isShown: (place: InjectedPlace) => boolean): string[] =>
        places.filter(isShown).map(textOfPlace);
      const sent = textsWhere(({ fill, isNamed }) => isNamed && (fill === 'always' || fill === 'withBody'));
      const lists = tool.mapper.filter(
        (entry) => entry.wholeBody && itemsName(inputSchemaOf(tool, entry.inputKey), key),
      );
      if (sent.some((place) => place !== key)) add(filled, key, sent);
      add(
        inSome,
        key,
        textsWhere(({ fill, isNamed }) => isNamed && fill === 'ifSent'),
      );
      add(
        inFreeForm,
        key,
        textsWhere(({ isFreeForm }) => isFreeForm === true),
      );
      if (transform.isCredential) {
        add(
          withheld,
          key,
          textsWhere(({ fill, isNamed }) => isNamed && fill === 'never'),
        );
      }
      add(transform.isCredential ? required : callers, key, (transform.callersPlaces ?? []).map(textOfPlace));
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
    ...lineOf(
      'an injected value fills every parameter and top-level body field of its name (a list or an object only where ' +
        'the request can carry it)',
      filled,
    ),
    ...lineOf(
      'an injected value is sent only where the call has the name, which some variants of the object do not have',
      inSome,
    ),
    ...lineOf(
      'in an object that takes any name, what a call sends under the name of an injected value is dropped or replaced',
      inFreeForm,
    ),
    ...lineOf('an injected value is NOT filled in the items of a body that is a list, set it with bodyMapper', inLists),
    ...lineOf(
      'the value injected for a credential is not sent in a parameter or body field of its name, which the tool does ' +
        'not list; fill one with a transform for its own input, and a property of a body that is one input with ' +
        'bodyMapper',
      withheld,
    ),
    ...lineOf(
      'the value injected for a credential is not sent in a parameter or body field of its name that the document ' +
        'requires or can require, which the call sets; fill one with a perTool or generator transform for its own ' +
        'input, and a property of a body that is one input with bodyMapper',
      required,
    ),
    ...lineOf(
      'the value injected for a credential of another tool is not sent here, where the name stays an argument of the ' +
        'call; fill it with a perTool or generator transform',
      callers,
    ),
  ];
}

/** What a log line shows of a place. */
export function textOfPlace({ inputKey, property }: Pick<InjectedPlace, 'inputKey' | 'property'>): string {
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
