import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { escapeControlCharacters } from '@frontmcp/utils';

import {
  placesOfTransform,
  type InjectedPlace,
  type PairName,
  type ToolInputTransform,
} from './openapi.injected-places';
import { mediaTypeKindOf } from './openapi.media-type';
import { buildRequest } from './openapi.request';
import { labelOf, refusedInput } from './openapi.request-errors';
import { encodedFieldsOf } from './openapi.request-forms';
import { isGiven } from './openapi.request-input';
import { isNameWithin, isPlainName, namesReadAs, sendsPropertyNames, type StyledValue } from './openapi.request-names';
import { styledParameter } from './openapi.request-parameters';
import { declaredProperty, declaredPropertyNames } from './openapi.schema-check';
import type { ExtendedToolMetadata, InputTransform } from './openapi.types';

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

function keyOfPlace({ inputKey, field, property }: InjectedPlace): string {
  return JSON.stringify([inputKey, field, property]);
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
    return {
      inputKey,
      fill: isBodyLess || (isCredential && !isOwn) ? 'never' : fill,
      isNamed: !isOwn || inputSchemaOf(tool, name) !== undefined,
      isOptional: !isOwn && !entries.some(({ required }) => required),
    };
  });

  const objects = tool.mapper
    .filter((entry) => !entry.security && !injected.has(entry.inputKey))
    .flatMap((entry) => objectsOf(tool, entry))
    .filter((object) => (object.field === undefined || !named.has(object.field)) && canSend(object, name))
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
      object.isChecked || credentials.some((other) => other.key === key && beside.includes(other));
    // The request has a credential under its name also where it is no input
    const credentialKeys = credentialKeysBeside(tool, object.entry);
    const isSentAlready =
      credentialKeys.includes(name) || beside.some(({ key }) => key === name) || formHasField(tool, object, name);
    const isOfCredential = namesReadAs(credentialKeys)(name);
    const isWithheld = isSentAlready || isOfCredential || isCredential || !isInDocument;
    const inEvery = isInOptionalBody(tool, object.entry) ? 'withBody' : 'always';
    const fill = isWithheld ? 'never' : naming === 'always' ? inEvery : 'ifSent';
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
    const isFreeForm = !isNaming(naming) && !own.isRefused && takesAnyName(object.schema);
    // Without a parameter of the name beside it, the property is the caller's when the value goes to one input alone
    if (isAlone && !isSentAlready) return sentNames;
    if (isCredential && !own.isRefused && canRequire(object.schema, propertyOf(object, name))) {
      callers.push(placeIn(tool, object, name, own));
      return sentNames;
    }
    const place = { ...placeIn(tool, object, name, own), isFreeForm, isOfCredential, ...madeFor(tool, object) };
    return [place, ...sentNames];
  });
  return { places: [...inputs, ...properties], callers };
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
    isOptional: true,
    // Without `page.size` in the document, `page` and `page[size]` are names of the caller
    ...(isSentAsPairs(entry) &&
      (isSent || isRefused || !NAME_SEPARATOR.test(name)) && {
        pair: { name, prefix, isReadAs: (other: string) => isSame(nameIn(prefix, other)) && !isOther(other) },
      }),
  };
  const input = inputSchemaOf(tool, entry.inputKey);
  const isOwn = isJsonObject(schema) && (field === undefined || propertySchemaOf(input, field) === schema);
  const byDefault = valueOf(input, 'default');
  return {
    ...place,
    isListed: namingOf(isOwn ? withoutOwnNames(schema) : schema, property) !== undefined,
    ...(isJsonObject(byDefault) && { default: byDefault }),
  };
}

/** Which properties the document takes an object with that the caller leaves out, and the form it is a field of. */
function madeFor(
  tool: McpOpenAPITool,
  { entry, field, schema }: SentObject,
): Pick<InjectedPlace, 'takesAlone' | 'formTakesAlone'> {
  const input = inputSchemaOf(tool, entry.inputKey);
  const isInputMade = !entry.required && (entry.type !== 'body' || takesBody(tool));
  const inputTakes = isInputMade ? (names: readonly string[]) => takesProperties(input, names) : undefined;
  if (field === undefined) return { takesAlone: inputTakes };
  return { takesAlone: (names) => takesProperties(schema, names), formTakesAlone: inputTakes };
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

/** The names of the credentials the request can have beside a parameter. */
function credentialKeysBeside(tool: McpOpenAPITool, entry: ParameterMapper): string[] {
  return tool.mapper.filter((other) => other.security && isSentBeside(other, entry)).map(({ key }) => key);
}

/** Whether a parameter is an object in brackets whose names some API reads as a credential beside it. */
function isObjectOfCredential(tool: McpOpenAPITool, entry: ParameterMapper): boolean {
  if (entry.security) return false;
  const isReadAsCredential = namesReadAs(credentialKeysBeside(tool, entry));
  return objectsOf(tool, entry).some(({ prefix }) => prefix !== undefined && isReadAsCredential(prefix));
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
  const { $ref, required, dependentRequired, dependentSchemas, allOf, anyOf, oneOf } = schema;
  if ($ref !== undefined || !takesObject(schema)) return false;
  const { minProperties, maxProperties } = schema;
  const { size } = new Set(names);
  if (typeof minProperties === 'number' && minProperties > size) return false;
  if (typeof maxProperties === 'number' && maxProperties < size) return false;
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
  for (const { inputKey, property, field, refusedFor, isListed, fill } of places) {
    const input = valueOf(properties, inputKey);
    const how = { isListed, isFilled: fill !== 'never' };
    if (property === undefined || refusedFor !== undefined || !isJsonObject(input)) continue;
    if (field !== undefined) {
      const object = propertySchemaOf(input, field);
      const fields = isJsonObject(object) && {
        properties: { ...(input['properties'] as JsonObject), [field]: withoutListed(object, property, how) },
      };
      properties[inputKey] = withValuesChanged({ ...input, ...fields }, (form) => {
        const value = form[field];
        return isJsonObject(value) ? { ...form, [field]: withoutProperties(value, [property]) } : form;
      });
      continue;
    }
    const object = withoutListed(input, property, how);
    const whole = tool.mapper.find((entry) => isWhole(entry) && entry.inputKey === inputKey);
    if (whole !== undefined && isUntypedObject(input)) {
      // A body the request has to have is sent as `null` too
      object['type'] = whole.wholeBody && whole.required ? 'object' : ['object', 'null'];
    }
    properties[inputKey] = object;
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

/** The schema an object's own `properties` have for a name. */
function propertySchemaOf(schema: unknown, name: string): unknown {
  return valueOf(valueOf(schema, 'properties'), name);
}

/** The tool's input schema without the inputs. */
export function withoutInputs(tool: McpOpenAPITool, inputKeys: ReadonlySet<string>): JsonObject {
  const schema = withoutNames((tool.inputSchema ?? {}) as JsonObject, (key) => !inputKeys.has(key));
  return isJsonObject(schema['properties']) ? schema : { ...schema, properties: {} };
}

/**
 * A copy of a schema whose own `properties` and `required` have only the names kept, with its keys in their order. A
 * `required` that loses its last name is left out: some versions of JSON Schema take no empty one.
 */
function withoutNames(schema: JsonObject, isKept: (name: string) => boolean): JsonObject {
  const { properties, required } = schema;
  const kept: JsonObject = { ...schema };
  if (isJsonObject(properties)) {
    kept['properties'] = Object.fromEntries(Object.entries(properties).filter(([name]) => isKept(name)));
  }
  if (Array.isArray(required) && required.length > 0) {
    const stillRequired = required.filter((name) => isKept(String(name)));
    if (stillRequired.length > 0) kept['required'] = stillRequired;
    else delete kept['required'];
  }
  return kept;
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
function objectAt(
  input: JsonObject,
  { inputKey, field }: Pick<InjectedPlace, 'inputKey' | 'field'>,
): JsonObject | undefined {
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

/**
 * Makes the object of a place where the caller sends none: what the document says for one that is left out, without the
 * names the server fills. None is made that the document or the request refuses.
 *
 * @param places - Every place of the tool
 */
function makeObject(
  tool: McpOpenAPITool,
  input: JsonObject,
  place: InjectedPlace,
  filled: FilledProperties,
  places: readonly InjectedPlace[],
): void {
  const { inputKey, field, takesAlone, formTakesAlone, default: byDefault = {} } = place;
  const isLeftOut = tool.mapper.some((entry) => entry.inputKey === inputKey && !isGiven(entry, input));
  const withFilled = (object: JsonObject, key: string): JsonObject => ({
    ...object,
    ...Object.fromEntries((filled.get(key) ?? []).map((name) => [name, ANY_TEXT])),
  });
  const make = (takes: InjectedPlace['takesAlone'], filledIn: (object: JsonObject) => JsonObject): void => {
    const isTaken = (object: JsonObject, beside?: JsonObject): boolean => {
      const whole = filledIn(object);
      return takes?.(Object.keys(whole)) === true && isSendable(tool, { [inputKey]: whole }, beside);
    };
    if (!isLeftOut) return;
    const shown = { [inputKey]: byDefault };
    const ofDocument = withoutInjected(shown, places, takenNames(tool, shown, places))[inputKey];
    if (!isTaken(ofDocument)) return;
    // What the call gives in another object goes before the default. No call keeps the server's value out with it
    input[inputKey] = [ofDocument, {}].find((object) => isTaken(object, input)) ?? ofDocument;
  };
  if (field === undefined) {
    make(takesAlone, (object) => withFilled(object, objectKeyOf({ inputKey })));
    return;
  }

  const inField = withFilled({}, objectKeyOf(place));
  if (!takesAlone?.(Object.keys(inField))) return;
  make(formTakesAlone, (form) => ({
    ...withFilled(form, objectKeyOf({ inputKey })),
    [field]: isJsonObject(form[field]) ? { ...form[field], ...inField } : inField,
  }));
  const sent = valueOf(input, inputKey);
  // A form has no `null`: a field that is one is left out
  if (isJsonObject(sent) && (sent[field] ?? null) === null) input[inputKey] = { ...sent, [field]: {} };
}

/** An injected value, and the places it is for. */
export interface InjectedValue {
  places: readonly InjectedPlace[];
  value: unknown;
}

/** The properties the server has a value for, by the object they are in. */
type FilledProperties = ReadonlyMap<string, readonly string[]>;

function objectKeyOf({ inputKey, field }: Pick<InjectedPlace, 'inputKey' | 'field'>): string {
  return JSON.stringify([inputKey, field]);
}

function filledPropertiesOf(values: readonly InjectedValue[]): FilledProperties {
  const filled = new Map<string, string[]>();
  for (const { places } of values) {
    for (const place of places) {
      if (place.property === undefined) continue;
      if (place.fill !== 'always' && place.fill !== 'withBody') continue;
      const key = objectKeyOf(place);
      filled.set(key, [...(filled.get(key) ?? []), place.property]);
    }
  }
  return filled;
}

/** The values without the places that can't hold them. */
function heldValues(tool: McpOpenAPITool, values: readonly InjectedValue[]): InjectedValue[] {
  const tried = values.flatMap(({ places, value }) => places.map((place) => ({ place, value })));
  // Mostly the request takes all of them. Only when it doesn't, it is asked for each
  if (isSendable(tool, tried.reduce(withTried, {}))) return [...values];
  return values.map(({ places, value }) => ({
    value,
    places: places.filter((place) => !place.isOptional || isSendable(tool, withTried({}, { place, value }))),
  }));
}

/** An input with a value in a place. What is wrong with a text the request says, so any other stands for it. */
function withTried(input: JsonObject, { place, value }: { place: InjectedPlace; value: unknown }): JsonObject {
  const { inputKey, field, property } = place;
  const tried = typeof value === 'string' ? ANY_TEXT : value;
  if (property === undefined) return { ...input, [inputKey]: tried };
  const object = { ...objectAt(input, place), [property]: tried };
  const whole = field === undefined ? object : { ...objectAt(input, { inputKey }), [field]: object };
  return { ...input, [inputKey]: whole };
}

const ANY_TEXT = 'a';
const NO_CREDENTIALS = { headers: {}, query: {}, cookies: {} };

/**
 * Whether the request takes values for some inputs, beside the names of the others that are sent in the same places.
 *
 * @param beside - Other inputs of the call, which the request is asked for with their values
 */
function isSendable(tool: McpOpenAPITool, values: JsonObject, beside: JsonObject = {}): boolean {
  const own = tool.mapper.filter((entry) => Object.hasOwn(values, entry.inputKey) && !entry.security);
  const mapper = tool.mapper
    .filter(({ type }) => own.some((entry) => entry.type === type))
    .map((entry) => ({ ...entry, required: false }));
  const inPath = own.filter(({ type }) => type === 'path').map(({ key }) => `{${key}}`);
  const metadata = { ...tool.metadata, servers: undefined, path: `/${inPath.join('/')}` };
  try {
    buildRequest({ ...tool, mapper, metadata }, { ...beside, ...values }, NO_CREDENTIALS, 'http://localhost');
    return true;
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
 */
export function setInjected(
  tool: McpOpenAPITool,
  input: JsonObject,
  taken: TakenNames,
  values: readonly InjectedValue[],
): void {
  const all = values.flatMap(({ places }) => places);
  // Asking the request takes time, and most places are objects or parameters in which nothing is set. No object has a
  // property whose value is `null`
  const isMeant = (place: InjectedPlace, value: unknown): boolean =>
    (place.property === undefined || value !== null) &&
    (place.fill === 'ifSent' ? Boolean(taken.get(place)?.length) : place.fill !== 'never');
  const meant = values
    .filter(({ value }) => value !== undefined)
    .map(({ places, value }) => ({ value, places: places.filter((place) => isMeant(place, value)) }));
  const given = heldValues(tool, meant);
  const filled = filledPropertiesOf(given);
  const setWhere = (isNow: (fill: InjectedPlace['fill']) => boolean): void => {
    for (const { places, value } of given) {
      setValue(tool, input, taken, filled, { places: places.filter(({ fill }) => isNow(fill)), value }, all);
    }
  };
  setWhere((fill) => fill === 'always' || fill === 'ifSent');
  if (isBodySent(tool, input, given)) setWhere((fill) => fill === 'withBody');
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
    makeObject(tool, input, place, filled, all);
    changeObject(input, place, (object) => {
      sent.add(sentIn);
      return { ...object, [property]: value };
    });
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
  const besideCredential = new Map<string, string[]>();
  const refused = new Map<string, string[]>();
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
    const objectsOfCredentials = tool.mapper
      .filter((entry) => isObjectOfCredential(tool, entry))
      .map(({ inputKey }) => inputKey);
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
      add(
        transform.isCredential ? withheld : besideCredential,
        key,
        textsWhere(
          ({ fill, isNamed, isOfCredential = false }) =>
            isNamed && fill === 'never' && (transform.isCredential || isOfCredential),
        ),
      );
      add(
        refused,
        key,
        textsWhere(({ inputKey, property, fill, isOptional }) => {
          // An optional parameter that shares the name is left out instead
          const isSent = property === undefined && fill !== 'never' && !isOptional;
          return isSent && objectsOfCredentials.includes(inputKey);
        }),
      );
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
      'an injected value is NOT filled in an object where its name is, or can be read as, that of a credential the ' +
        'request can have beside it',
      besideCredential,
    ),
    ...lineOf(
      'a call with an injected object fails where a name in it can be read as that of a credential the request can ' +
        'have beside it',
      refused,
    ),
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
