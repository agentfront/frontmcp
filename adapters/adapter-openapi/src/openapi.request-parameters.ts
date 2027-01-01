import { buildHttpRequest, type McpOpenAPITool, type ParameterMapper } from 'mcp-from-openapi';

import { injectedPropertiesOf, isInjected } from './openapi.injected-places';
import { mediaTypeKindOf } from './openapi.media-type';
import { labelOf, refusedInput } from './openapi.request-errors';
import { formFieldsOf } from './openapi.request-forms';
import { ObjectNames, sendsPropertyNames, type StyledValue } from './openapi.request-names';
import { textsOf, type TextOptions } from './openapi.request-texts';
import { declaredProperty, declaredPropertyNames } from './openapi.schema-check';

/** A parameter for `buildHttpRequest`: its mapper entry, and its value. */
export interface PreparedParameter {
  mapper: ParameterMapper;
  value: unknown;
}

export interface ParameterOptions extends TextOptions {
  /** The names of the parameters in the same place, when an object can be sent as names there. */
  names?: ObjectNames;
  /** The names of the credentials in the same place. */
  credentials?: readonly string[];
}

/** A mapper entry as the rules for its value read it. */
export function styledParameter(tool: McpOpenAPITool, mapper: ParameterMapper): StyledValue {
  const { type, key, style, explode, allowReserved, inputKey, wholeQuery, serialization } = mapper;
  const schema = declaredProperty(tool.inputSchema, tool.inputSchema, inputKey);
  const byServer = {
    injected: injectedPropertiesOf(tool, inputKey).get(undefined),
    isInjected: isInjected(tool, inputKey),
  };
  if (wholeQuery) {
    return { type, key, schema, ...byServer, explode: mediaTypeKindOf(serialization?.contentType ?? '') === 'form' };
  }
  // A parameter with a media type is one text
  if (serialization?.contentType !== undefined) {
    return { type, key, schema, isInjected: byServer.isInjected, explode: false };
  }
  // The library reads `allowReserved` in a query only
  return { type, key, style, explode, allowReserved: type === 'query' && allowReserved, schema, ...byServer };
}

/**
 * A parameter the library sends as the API reads it: its value checked, and escaped where the library sends it as it
 * is.
 */
export function prepareParameter(
  tool: McpOpenAPITool,
  mapper: ParameterMapper,
  value: StyledValue,
  input: unknown,
  { names, credentials, ...options }: ParameterOptions,
): PreparedParameter {
  const contentType = mapper.serialization?.contentType;
  const object = isRecord(input) && sendsPropertyNames(value) ? input : undefined;
  // The lengths of its names come first, and then its texts, which limit how deep the names nest
  if (object) names?.assertLengths(value, object);
  const texts = contentType === undefined ? textsOf(tool, value, input, options) : undefined;
  if (object) names?.assertOwn(value, object);
  if (contentType === undefined) return { mapper, value: texts };

  switch (mediaTypeKindOf(contentType)) {
    case 'json': {
      const json = jsonTextOf(tool, value, input);
      if (value.type === 'path') textsOf(tool, { ...value, schema: undefined }, json, options);
      // The library takes no `null`, and a cookie can't carry the quotes of a JSON text
      return value.type === 'cookie' || input === null
        ? asText(tool, mapper, value, json)
        : { mapper: withContentType(mapper, 'application/json'), value: input };
    }
    case 'form': {
      if (!isRecord(input)) throw refusedInput(tool, `${labelOf(value)} is sent as a form, so it has to be an object`);
      new ObjectNames(tool, []).assertOwn({ ...value, isForm: true }, input);
      const { encoding } = mapper.serialization as { encoding?: unknown };
      const properties = declaredPropertyNames(tool.inputSchema, value.schema);
      const declared = new Map(
        properties.map((name) => [name, declaredProperty(tool.inputSchema, value.schema, name)]),
      );
      const injected = injectedPropertiesOf(tool, mapper.inputKey);
      const filled = value.isInjected ? Object.keys(input) : injected.get(undefined);
      const form = { type: 'query' as const, encoding, declared, injected, filled, credentials };
      const fields = formFieldsOf(tool, form, input);
      // The library sends the text of a form in a cookie as it is
      return value.type === 'cookie'
        ? asText(tool, mapper, value, formTextOf(tool, mapper, value, fields))
        : { mapper, value: fields };
    }
    default:
      if (typeof input === 'object') {
        throw refusedInput(tool, `${labelOf(value)} is sent as '${contentType}', so it has to be a text`);
      }
      return asText(tool, mapper, value, input, options);
  }
}

/** A parameter sent as the text of its value in its media type. */
function asText(
  tool: McpOpenAPITool,
  mapper: ParameterMapper,
  value: StyledValue,
  text: unknown,
  options: TextOptions = {},
): PreparedParameter {
  const texts = textsOf(tool, { ...value, schema: undefined }, text, options);
  if (value.type !== 'cookie') return { mapper: withContentType(mapper, 'text/plain'), value: texts };
  const { serialization: _mediaType, ...plain } = mapper;
  return { mapper: plain, value: texts };
}

/** The text of a parameter that is a form, before the escaping of its place. */
function formTextOf(tool: McpOpenAPITool, mapper: ParameterMapper, value: StyledValue, fields: object): string {
  const field: ParameterMapper = { ...mapper, type: 'query', key: 'form', inputKey: 'form' };
  const operation = { ...tool, mapper: [field], metadata: { ...tool.metadata, path: '/' } };
  try {
    return buildHttpRequest(operation, { form: fields }, { baseUrl: '' }).query['form'][0];
  } catch {
    throw refusedInput(tool, `${labelOf(value)} cannot be sent as the document describes it`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withContentType(mapper: ParameterMapper, contentType: string): ParameterMapper {
  return { ...mapper, serialization: { ...mapper.serialization, contentType } };
}

function jsonTextOf(tool: McpOpenAPITool, value: StyledValue, input: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    // An object that contains itself, or a value JSON has no form for
  }
  if (json === undefined) throw refusedInput(tool, `${labelOf(value)} cannot be written as JSON`);
  return json;
}
