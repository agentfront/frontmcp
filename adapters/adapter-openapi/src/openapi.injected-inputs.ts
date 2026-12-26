import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { escapeControlCharacters } from '@frontmcp/utils';

import { mediaTypeKindOf } from './openapi.media-type';
import { labelOf, refusedInput } from './openapi.request-errors';
import { encodedFieldsOf } from './openapi.request-forms';
import { isGiven } from './openapi.request-input';
import { isNameWithin, isPlainName, namesReadAs, sendsPropertyNames, type StyledValue } from './openapi.request-names';
import { styledParameter } from './openapi.request-parameters';
import { declaredProperty, declaredPropertyNames } from './openapi.schema-check';
import type {
  ExtendedToolMetadata,
  InjectedPlace,
  InputTransform,
  PairName,
  ToolInputTransform,
} from './openapi.types';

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
    .filter((object) => (object.field === undefined || !named.has(object.field)) && canSend(object, name))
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
      object.isChecked || credentials.some((other) => other.key === key && beside.includes(other));
    const isSentAlready = beside.some(({ key }) => key === name) || formHasField(tool, object, name);
    const fill = isSentAlready || isCredential || !isInDocument ? 'never' : naming === 'always' ? 'always' : 'ifSent';
    // An input that was split is injected under another name than it is sent with
    const sentNames = beside
      .filter(({ inputKey, key }) => inputKeys.includes(inputKey) && key !== name && canSend(object, key))
      .map(({ key }) => placeIn(tool, object, key, { fill: 'never', isRefused: isRefused(key), isSent: true }));
    const own: NameInObject = {
      fill,
      isNamed: isNaming(naming),
      isRefused: isSentAlready && isRefused(name),
      isSent: isInDocument,
    };
    const made = fill === 'always' ? madeFor(tool, object, filled) : {};
    return [{ ...placeIn(tool, object, name, own), ...made }, ...sentNames];
  });
  return [...inputs, ...properties];
}

/** An object whose properties are sent as names of their own: an input, or a field of a form that is one input. */
interface SentObject {
  entry: ParameterMapper;
  field?: string;
  /** What stands before each property in its name: the `filter` of `filter[size]`, in a `deepObject`. */
  prefix?: string;
  /** Whether a name that is sent beside it is refused in it, as in every form and every `deepObject`. */
  isChecked: boolean;
  schema: unknown;
}

/** The objects among the values of an entry of the mapper that send their properties as names. */
function objectsOf(tool: McpOpenAPITool, entry: ParameterMapper): SentObject[] {
  const schema = inputSchemaOf(tool, entry.inputKey);
  const objectOf = (value: StyledValue): SentObject => {
    const prefix = value.style === 'deepObject' ? value.key : undefined;
    return { entry, prefix, isChecked: prefix !== undefined || entry.type === 'body', schema };
  };
  if (!isWhole(entry) && entry.type !== 'body') {
    const value = styledParameter(tool, entry);
    return sendsPropertyNames(value) ? [objectOf(value)] : [];
  }
  const fields = encodedFieldsOf(entry).filter(sendsPropertyNames);
  if (!isWhole(entry)) return fields.filter(({ key }) => key === entry.key).map(objectOf);
  const inFields = fields.map((value) => {
    const field = value.key;
    return { ...objectOf(value), field, isChecked: true, schema: declaredProperty(tool.inputSchema, schema, field) };
  });
  return [{ entry, isChecked: false, schema }, ...inFields];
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

function placeIn(tool: McpOpenAPITool, object: SentObject, name: string, how: NameInObject): InjectedPlace {
  const { fill, isNamed = false, isRefused, isSent } = how;
  const { entry, field, prefix, isChecked, schema } = object;
  const property = propertyOf(object, name);
  // The request refuses a name that is not plain
  const isOther = (other: string): boolean =>
    isNaming(namingOf(schema, other)) || (isChecked && !isPlainName(other, entry.type));
  const isSame = namesReadAs([name]);
  const place: InjectedPlace = {
    inputKey: entry.inputKey,
    property,
    field,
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
  if (field !== undefined) {
    const isOwn = isJsonObject(schema) && propertySchemaOf(inputSchemaOf(tool, entry.inputKey), field) === schema;
    return { ...place, isListed: namingOf(isOwn ? withoutOwnNames(schema) : schema, property) !== undefined };
  }
  if (!isJsonObject(schema)) return place;
  const isListed = namingOf(withoutOwnNames(schema), property) !== undefined;
  return { ...place, isListed, ...(isJsonObject(schema['default']) && { default: schema['default'] }) };
}

/** Whether an object the caller can leave out is one the document takes with the server's values alone. */
function madeFor(
  { inputSchema, metadata }: McpOpenAPITool,
  object: SentObject,
  filled: ReadonlySet<string>,
): Pick<InjectedPlace, 'isMade' | 'isFormMade'> {
  const { entry, field, schema } = object;
  const names = [...filled].map((name) => propertyOf(object, name));
  const input = inputSchemaOf({ inputSchema }, entry.inputKey);
  const inInput = [...(field === undefined ? names : [field, ...filled]), ...defaultNames(input)];
  // `fetch` sends no body with GET and HEAD
  const isBodyLess = entry.type === 'body' && /^(?:get|head)$/i.test(metadata.method);
  const isInputMade = !entry.required && !isBodyLess && takesProperties(input, inInput);
  if (field === undefined) return { isMade: isInputMade };
  const isMade = takesProperties(schema, names);
  return { isMade, isFormMade: isMade && isInputMade };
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
  if (type !== 'body' && !wholeQuery) return true;
  return ['form', 'multipart'].includes(mediaTypeKindOf(serialization?.contentType ?? ''));
}

/** What separates the parts of a name. */
const NAME_SEPARATOR = /[[\].]/;

/** Whether a parameter or field is sent with its name in the same place as the properties of an object. */
function isSentBeside({ type, style }: ParameterMapper, object: ParameterMapper): boolean {
  // Of the parameters in a path, only a matrix one is sent with its name
  return type === object.type && (type !== 'path' || style === 'matrix');
}

/** Whether a form that is one input declares a field of the name, beside the field the object is in. */
function formHasField(tool: McpOpenAPITool, { entry, field }: SentObject, name: string): boolean {
  if (field === undefined) return false;
  return declaredPropertyNames(tool.inputSchema, inputSchemaOf(tool, entry.inputKey)).includes(name);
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
  for (const { inputKey, property, field, refusedFor, isListed } of places) {
    const input = valueOf(properties, inputKey);
    if (property === undefined || refusedFor !== undefined || !isJsonObject(input)) continue;
    if (field !== undefined) {
      const object = propertySchemaOf(input, field);
      if (!isJsonObject(object)) continue;
      const fields = { ...(input['properties'] as JsonObject), [field]: withoutListed(object, property, isListed) };
      properties[inputKey] = { ...input, properties: fields };
      continue;
    }
    const listed = withoutListed(input, property, isListed);
    if (isUntypedObject(listed)) listed['type'] = isRequiredBody(tool, inputKey) ? 'object' : ['object', 'null'];
    properties[inputKey] = listed;
  }
  return { ...schema, properties };
}

/** An object's schema without a property the server alone fills. */
function withoutListed(schema: JsonObject, property: string, isListed = false): JsonObject {
  // Part of a schema can still ask for the property: then all of it stays, and the caller's value is replaced
  const listed = isListed ? { ...schema } : withoutNames(schema, (name) => name !== property);
  if (isJsonObject(listed['default'])) listed['default'] = withoutProperties(listed['default'], [property]);
  return listed;
}

/** Whether an input is a body the request has to have: there `null` is sent as the body. */
function isRequiredBody(tool: McpOpenAPITool, inputKey: string): boolean {
  return tool.mapper.some((entry) => entry.wholeBody && entry.required && entry.inputKey === inputKey);
}

/** The schema an object's own `properties` have for a name. */
function propertySchemaOf(schema: unknown, name: string): unknown {
  return valueOf(valueOf(schema, 'properties'), name);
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

const OBJECT_KEYWORDS = ['properties', 'required', 'additionalProperties', 'patternProperties'];

/** Whether a schema describes an object, and names no type: by itself it takes a text or a list as well. */
function isUntypedObject(schema: JsonObject): boolean {
  return describesObject(schema) && takesOtherTypes(schema);
}

function describesObject(schema: unknown): boolean {
  if (!isJsonObject(schema)) return false;
  if (schema['type'] !== undefined) return [schema['type']].flat().includes('object');
  if (OBJECT_KEYWORDS.some((keyword) => schema[keyword] !== undefined)) return true;
  const variants = [listOf(schema['anyOf']), listOf(schema['oneOf'])];
  return (
    listOf(schema['allOf']).some(describesObject) ||
    variants.some((parts) => parts.length > 0 && parts.every(describesObject))
  );
}

function takesOtherTypes(schema: unknown): boolean {
  if (!isJsonObject(schema)) return true;
  if (schema['type'] !== undefined) return [schema['type']].flat().some((type) => type !== 'object' && type !== 'null');
  const variants = [listOf(schema['anyOf']), listOf(schema['oneOf'])];
  return (
    listOf(schema['allOf']).every(takesOtherTypes) &&
    variants.every((parts) => parts.length === 0 || parts.some(takesOtherTypes))
  );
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
    const key = JSON.stringify([place.inputKey, place.field]);
    inPairs.set(key, [...(inPairs.get(key) ?? []), [place, place.pair]]);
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
 * Checks that no object of the caller has the name of a field or parameter that is sent beside it.
 *
 * @throws InvalidInputError when one has
 */
export function assertNoneRefused(tool: McpOpenAPITool, input: JsonObject, taken: TakenNames): void {
  for (const [place, names] of taken) {
    const { inputKey, field, sentIn, refusedFor } = place;
    if (refusedFor === undefined || sentIn === undefined) continue;
    if (names.length === 0 || objectAt(input, place) === undefined) continue;
    const label = labelOf({ type: sentIn, key: field ?? inputKey });
    throw refusedInput(
      tool,
      `${label[0].toUpperCase()}${label.slice(1)} cannot have a property that is sent as part of ` +
        labelOf({ type: sentIn, key: refusedFor }),
    );
  }
}

/** The caller's arguments without the values the server fills. */
export function withoutInjected<T>(input: T, places: readonly InjectedPlace[], taken: TakenNames): T {
  if (places.length === 0 || !isJsonObject(input)) return input;
  const inputKeys = new Set(places.filter(({ property }) => property === undefined).map(({ inputKey }) => inputKey));
  const kept: JsonObject = Object.fromEntries(Object.entries(input).filter(([key]) => !inputKeys.has(key)));
  for (const place of places) {
    const names = taken.get(place) ?? [];
    if (names.length === 0 || place.refusedFor !== undefined) continue;
    changeObject(kept, place, (object) => withoutProperties(object, names));
  }
  return kept as T;
}

/** The object a place is in, where the arguments have one. */
function objectAt(input: JsonObject, { inputKey, field }: InjectedPlace): JsonObject | undefined {
  const object = field === undefined ? valueOf(input, inputKey) : valueOf(valueOf(input, inputKey), field);
  return isJsonObject(object) ? object : undefined;
}

/** Puts another object in the stead of the one a place is in, where the arguments have one. */
function changeObject(input: JsonObject, place: InjectedPlace, change: (object: JsonObject) => JsonObject): void {
  const { inputKey, field } = place;
  const object = objectAt(input, place);
  if (object === undefined) return;
  input[inputKey] = field === undefined ? change(object) : { ...(input[inputKey] as object), [field]: change(object) };
}

/** Makes the object of a place where the caller sends none: what the document says for one that is left out. */
function makeObject(tool: McpOpenAPITool, input: JsonObject, place: InjectedPlace): void {
  const { inputKey, field, isMade = false, isFormMade = false, default: byDefault } = place;
  const isLeftOut = tool.mapper.some((entry) => entry.inputKey === inputKey && !isGiven(entry, input));
  if (isLeftOut && (field === undefined ? isMade : isFormMade)) input[inputKey] = { ...byDefault };
  if (field === undefined || !isMade) return;
  const form = valueOf(input, inputKey);
  if (isJsonObject(form) && form[field] === undefined) input[inputKey] = { ...form, [field]: {} };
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
    if (filled.has(sentIn)) continue;
    if (fill === 'ifSent' && !taken.get(place)?.length) continue;
    makeObject(tool, input, place);
    changeObject(input, place, (object) => {
      filled.add(sentIn);
      return { ...object, [property]: value };
    });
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

function textOfPlace({ inputKey, field, property }: InjectedPlace): string {
  return [inputKey, field, property].filter((name) => name !== undefined).join('.');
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
