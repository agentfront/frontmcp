import { buildHttpRequest, type McpOpenAPITool, type ResolvedSecurity } from 'mcp-from-openapi';

import { withBody } from './openapi.request-body';
import { RequestCredentials } from './openapi.request-credentials';
import { labelOf, refusedInput, unbuiltRequest } from './openapi.request-errors';
import { givenEntriesOf, requestBodyOf, withRequiredDefaults } from './openapi.request-input';
import { ObjectNames } from './openapi.request-names';
import { prepareParameter, styledParameter, type PreparedParameter } from './openapi.request-parameters';
import { assertPathIsFilled, assertPathStaysOnOperation, serverUrlOf } from './openapi.request-url';
import { cookieNamesReadIn } from './openapi.wire-texts';

/** Options for {@link buildRequest} */
export interface BuildRequestOptions {
  /**
   * Send a `/` in a path parameter's value as `%2F` instead of refusing the value, for an API whose ids contain one.
   * A `\` and an empty, `.` or `..` segment stay refused.
   * @default false
   */
  allowPathSlashes?: boolean;
}

/** An HTTP request without its body. */
export interface RequestHead {
  url: string;
  /** The method as it is sent, such as `GET`. */
  method: string;
  headers: Headers;
}

/** An HTTP request, ready for `fetch`. */
export interface RequestConfig extends RequestHead {
  /**
   * The body in the media type of the operation: a text for JSON and most others, a `FormData` or `Blob` for
   * `multipart/form-data`, or the text or bytes of a binary body.
   */
  body?: BodyInit;
  /** The body before it is serialized: an object of its properties, or the value that is the whole body. */
  rawBody?: unknown;
}

/**
 * Builds the HTTP request of an OpenAPI tool with `buildHttpRequest` of `mcp-from-openapi`, which sends each parameter
 * and the body as the OpenAPI document describes them.
 *
 * @param tool - OpenAPI tool definition with mapper
 * @param input - User input parameters
 * @param security - Resolved security (headers, query params, etc.)
 * @param baseUrl - API base URL, for an operation without a server of its own
 * @param options - Options
 * @returns Request configuration ready for fetch
 * @throws InvalidInputError for an input the operation can't be sent with
 * @throws PublicMcpError (`INVALID_PATH_PARAMETER`) for a path parameter that is empty, a dot segment, or holds `/` or `\`
 * @throws PublicMcpError (`INVALID_HEADER_VALUE`) for a value a header can't carry
 */
export function buildRequest(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  security: ResolvedSecurity,
  baseUrl: string,
  options: BuildRequestOptions = {},
): RequestConfig {
  const { rawBody, ...head } = buildRequestHead(tool, input, security, baseUrl, options);
  return withBody(tool, head, rawBody);
}

/** The request without its body, and the body the input gives, which {@link withBody} adds to it. */
export function buildRequestHead(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  security: ResolvedSecurity,
  baseUrl: string,
  options: BuildRequestOptions = {},
): RequestHead & { rawBody: unknown } {
  const apiBaseUrl = serverUrlOf(tool, baseUrl);
  const credentials = new RequestCredentials(tool, security);
  const values = withRequiredDefaults(tool, input);
  const parameters = parametersOf(tool, values, credentials, options);
  const rawBody = requestBodyOf(tool, values);
  assertPathIsFilled(
    tool,
    parameters.flatMap(({ mapper }) => (mapper.type === 'path' ? mapper.key : [])),
  );

  const request = builtRequest(tool, [...parameters, ...credentials.asParameters()], apiBaseUrl, options);
  assertPathStaysOnOperation(tool, apiBaseUrl, request.url);
  assertCookieTextOwn(tool, request, credentials);

  const headers = new Headers({ accept: 'application/json' });
  for (const [name, value] of [...credentials.headers(), ...Object.entries(request.headers)]) {
    const cookies = name.toLowerCase() === 'cookie' ? headers.get(name) : null;
    headers.set(name, cookies === null ? value : `${cookies}; ${value}`);
  }
  return { url: request.url, method: request.method, headers, rawBody };
}

/**
 * Checks that a header parameter `Cookie` holds no cookie the request sends, or can send, as another parameter or as a
 * credential.
 *
 * @throws InvalidInputError when it does: which of two cookies with one name an API reads is its choice
 */
function assertCookieTextOwn(
  tool: McpOpenAPITool,
  { headers, cookies }: ReturnType<typeof buildHttpRequest>,
  credentials: RequestCredentials,
): void {
  // The key `builtRequest` gives the parameter; the library writes the other cookies in `Cookie`
  const text = headers['cookie'];
  if (text === undefined) return;
  const parameters = tool.mapper.filter(({ type, security }) => type === 'cookie' && !security);
  const values = parameters.map((mapper) => styledParameter(tool, mapper));
  const names = new ObjectNames(tool, values, [...credentials.namesIn('cookie'), ...Object.keys(cookies)]);
  for (const name of cookieNamesReadIn(text)) {
    const owner = names.ownerOf(name);
    if (owner === undefined) continue;
    const cookie = labelOf({ type: 'cookie', key: owner });
    throw refusedInput(tool, `Header parameter 'Cookie' cannot hold a cookie that is sent as part of ${cookie}`);
  }
}

const PARAMETER_PLACES = new Set(['path', 'query', 'header', 'cookie']);

/** The parameters the input gives a value for, as the library takes them. */
function parametersOf(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  credentials: RequestCredentials,
  options: BuildRequestOptions,
): PreparedParameter[] {
  const entries = tool.mapper.filter((mapper) => mapper.type !== 'body' && !mapper.security);
  const unknown = entries.find(({ type }) => !PARAMETER_PLACES.has(type));
  if (unknown) {
    const { type, key } = unknown;
    throw new Error(`Unknown mapper type '${type}' for parameter '${key}' in operation '${tool.name}'`);
  }
  const values = new Map(entries.map((mapper) => [mapper, styledParameter(tool, mapper)]));
  const namesIn = (place: 'path' | 'query' | 'cookie'): ObjectNames => {
    // Of the parameters in a path, only a matrix one is sent with its name
    const named = [...values.values()].filter(
      ({ type, style }) => type === place && (type !== 'path' || style === 'matrix'),
    );
    return new ObjectNames(tool, named, credentials.namesIn(place));
  };
  const names = { path: namesIn('path'), query: namesIn('query'), cookie: namesIn('cookie') };

  return givenEntriesOf(tool, entries, input).map((mapper) => {
    // The name of a whole query is not sent
    if (!mapper.wholeQuery) credentials.assertNotNamed(mapper);
    const value = values.get(mapper) ?? styledParameter(tool, mapper);
    return prepareParameter(tool, mapper, value, input[mapper.inputKey], {
      ...options,
      names: names[mapper.type as keyof typeof names],
      credentials: mapper.wholeQuery ? credentials.namesIn('query') : [],
    });
  });
}

function builtRequest(
  tool: McpOpenAPITool,
  parameters: PreparedParameter[],
  baseUrl: string,
  options: BuildRequestOptions,
): ReturnType<typeof buildHttpRequest> {
  const mapper = parameters.map(({ mapper: entry }, index) => ({
    ...entry,
    // The library writes the cookies in `Cookie`, over a header parameter of that name
    key: entry.type === 'header' && entry.key.toLowerCase() === 'cookie' ? 'cookie' : entry.key,
    // An input key of its own, which no value of the caller has
    inputKey: String(index),
  }));
  const values = Object.fromEntries(parameters.map(({ value }, index) => [index, value]));
  try {
    return buildHttpRequest({ ...tool, mapper }, values, { allowPathSlashes: options.allowPathSlashes, baseUrl });
  } catch (error) {
    throw unbuiltRequest(tool, error);
  }
}
