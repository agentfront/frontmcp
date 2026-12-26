import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { InvalidInputError } from '@frontmcp/sdk';

import { mediaTypeKindOf } from './openapi.media-type';
import { bodyEntriesOf, bodyMediaTypeOf } from './openapi.request-body';

/**
 * The input with the `default` of each required parameter it leaves out, which the request is sent with. `null` leaves a
 * parameter out, except where it is written as JSON.
 */
export function withRequiredDefaults(
  { mapper: entries, inputSchema }: Pick<McpOpenAPITool, 'mapper' | 'inputSchema'>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const properties = (inputSchema?.properties ?? {}) as Record<string, { default?: unknown } | boolean | null>;
  const defaults = entries.flatMap((mapper): [string, unknown][] => {
    const { inputKey, required, security } = mapper;
    if (security || !required || isGiven(mapper, input) || !Object.hasOwn(properties, inputKey)) return [];
    const property = properties[inputKey];
    const value = typeof property === 'object' ? property?.default : undefined;
    return value === undefined ? [] : [[inputKey, value]];
  });
  return Object.fromEntries([...Object.entries(input), ...defaults]);
}

/**
 * The entries of the mapper that the input gives a value for.
 *
 * @throws InvalidInputError when it gives none for a required one
 */
export function givenEntriesOf(
  tool: McpOpenAPITool,
  entries: ParameterMapper[],
  input: Record<string, unknown>,
): ParameterMapper[] {
  return entries.filter((mapper) => {
    if (isGiven(mapper, input)) return true;
    if (!mapper.required) return false;
    const { type, key, inputKey } = mapper;
    throw new InvalidInputError(
      `Required ${type} parameter '${key}' (input: '${inputKey}') is missing for operation '${tool.name}'`,
    );
  });
}

/** The body the input gives, before it is serialized: an object of its properties, or the value that is the body. */
export function requestBodyOf(tool: McpOpenAPITool, input: Record<string, unknown>): unknown {
  const entries = bodyEntriesOf(tool);
  const given = givenEntriesOf(tool, entries, input);
  if (given[0]?.wholeBody) return input[given[0].inputKey];
  // A required body is sent though the input gives none of its properties, but `fetch` sends none with GET and HEAD
  const isRequired = entries.some(({ serialization }) => serialization?.requiredBody);
  if (given.length === 0 && (!isRequired || /^(?:get|head)$/i.test(tool.metadata.method))) return undefined;
  return Object.fromEntries(given.map(({ key, inputKey }) => [key, input[inputKey]]));
}

/** Whether the input gives a value for a parameter; `null` counts only where it is written as JSON. */
export function isGiven(mapper: ParameterMapper, input: Record<string, unknown>): boolean {
  const value = Object.hasOwn(input, mapper.inputKey) ? input[mapper.inputKey] : undefined;
  return value === null ? isWrittenAsJson(mapper) : value !== undefined;
}

function isWrittenAsJson(mapper: ParameterMapper): boolean {
  if (mapper.type === 'body') {
    const { kind } = bodyMediaTypeOf([mapper], null);
    // An object is written as JSON in a media type that is no form
    return kind === 'json' || (kind === 'other' && !mapper.wholeBody);
  }
  return mediaTypeKindOf(mapper.serialization?.contentType ?? '') === 'json';
}
