import type { McpOpenAPITool, ParameterMapper, SecurityResolver } from 'mcp-from-openapi';

import { InvalidInputError, PublicMcpError } from '@frontmcp/sdk';
import {
  escapeControlCharacters,
  pathParameterProblem,
  readTextWithLimit,
  ResponseTooLargeError,
  trimTrailing,
  validateBaseUrl,
} from '@frontmcp/utils';

import { injectedPropertiesOf, isInjected, type OnLeftOut } from './openapi.injected-places';
import {
  canRequire,
  defaultsOf,
  isJsonObject,
  namesReadAs,
  namingOf,
  requiredNamesOf,
  shortened,
  withoutProperties,
} from './openapi.names';
import { wholeBodyOf, type WholeBody } from './openapi.request-body';

/** Whether the document gives the address the calls of a tool are sent to. */
export function namesServer({ metadata }: McpOpenAPITool): boolean {
  return /^https?:/i.test(metadata.servers?.[0]?.url ?? '');
}

/** What the server says at startup, and a call when it fails, where neither `baseUrl` nor the document has an address. */
export function noServerText(operations: string): string {
  return (
    `The document names no server with an http(s) address for ${operations}, so no call can be sent. ` +
    "Set baseUrl to the address of the API, such as baseUrl: 'https://api.example.com'"
  );
}

/**
 * Request configuration for building HTTP requests
 */
export interface RequestConfig {
  url: string;
  headers: Headers;
  body?: Record<string, unknown>;
  /** Set where one input is the whole body: {@link serializeBody} sends its value, not the object that holds it. */
  wholeBody?: WholeBody;
}

/**
 * Coerce a value to string with type validation.
 * Throws if the value is an object/array that can't be safely stringified.
 *
 * @param value - Value to coerce
 * @param paramName - Parameter name for error messages
 * @param location - Parameter location (path/query/header)
 * @returns String representation of the value
 */
function coerceToString(value: unknown, paramName: string, location: string): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'object') {
    throw new InvalidInputError(
      `${location} parameter '${paramName}' cannot be an ${Array.isArray(value) ? 'array' : 'object'}`,
    );
  }
  return String(value);
}

type QueryPair = [name: string, value: string];

/** What joins the items of a query array, or an object's names and values, when they are not exploded. */
const QUERY_DELIMITERS: Record<string, string> = { form: ',', spaceDelimited: ' ', pipeDelimited: '|' };

/** The error for a name that a value of the input and a credential are both sent under. */
export function queryCollision(tool: McpOpenAPITool, name: string): Error {
  return new Error(
    `Query parameter collision: '${name}' is provided both as user input and security parameter. ` +
      `This could indicate a security misconfiguration in operation '${tool.name}'.`,
  );
}

/** Whether the properties of an object are sent as query parameters of their own names. */
export function sendsPropertyNames(mapper: ParameterMapper): boolean {
  const style = mapper.style ?? 'form';
  const explode = mapper.explode ?? style === 'form';
  return mapper.type === 'query' && style !== 'deepObject' && explode && !isJsonContentParameter(mapper);
}

/**
 * The query pairs a parameter is sent as, by its OpenAPI `style` and `explode`. With `form` (the default) and
 * `explode: true` (its default) an array repeats the key and an object sends each property as its own parameter;
 * unexploded, the items are joined by the style's delimiter. `deepObject` sends `name[property]=value`.
 */
function serializeQueryParameter(mapper: ParameterMapper, value: unknown): QueryPair[] {
  const style = mapper.style ?? 'form';
  const explode = mapper.explode ?? style === 'form';
  const name = mapper.key;
  const delimiter = QUERY_DELIMITERS[style] ?? ',';

  if (Array.isArray(value)) {
    const items = value.map((item) => coerceToString(item, name, 'query'));
    return explode ? items.map((item): QueryPair => [name, item]) : [[name, items.join(delimiter)]];
  }

  if (typeof value === 'object' && value !== null) {
    const properties = Object.entries(value)
      .filter(([, propertyValue]) => propertyValue !== undefined)
      .map(([property, propertyValue]): QueryPair => [property, coerceToString(propertyValue, name, 'query')]);
    if (style === 'deepObject') {
      return properties.map(([property, propertyValue]): QueryPair => [`${name}[${property}]`, propertyValue]);
    }
    return sendsPropertyNames(mapper) ? properties : [[name, properties.flat().join(delimiter)]];
  }

  return [[name, coerceToString(value, name, 'query')]];
}

/** The names the properties of an object are sent under in the query; none for a value sent under the parameter's own. */
function sentNamesOf(mapper: ParameterMapper, value: unknown): { property: string; name: string }[] | undefined {
  const isInBrackets = mapper.style === 'deepObject';
  if (!isJsonObject(value) || !(isInBrackets || sendsPropertyNames(mapper))) return undefined;
  return Object.keys(value)
    .filter((property) => value[property] !== undefined)
    .map((property) => ({ property, name: isInBrackets ? `${mapper.key}[${property}]` : property }));
}

/** The names in the query of a request that are the server's own. */
interface ServersNames {
  /** Whether a name is that of a credential it sends. */
  isCredential: (name: string) => boolean;
  /** The credential it sends that an API can read in a name. */
  credentialOf: (name: string) => string | undefined;
  /** The credential of the operation that a name is, as APIs read it, and that the server has no value for. */
  missingCredentialOf: (name: string) => string | undefined;
  /** The input whose object, filled by an input transform, is sent under a name. */
  objectOf: (name: string) => string | undefined;
}

function serversNamesOf(tool: McpOpenAPITool, input: Record<string, unknown>, credentials: string[]): ServersNames {
  const inQuery = tool.mapper.filter(({ type }) => type === 'query');
  const missing = inQuery.filter(({ key, security }) => security && !credentials.includes(key)).map(({ key }) => key);
  const credentialOf = ownerIn(credentials.map((key) => [key, key]));
  const ofObjects = inQuery
    .filter(({ inputKey, security }) => !security && isInjected(tool, inputKey))
    .flatMap((mapper) => {
      const names = sentNamesOf(mapper, parameterInputValue(tool, mapper, input)) ?? [];
      return names.map(({ name }): [string, string] => [name, mapper.inputKey]);
    })
    .filter(([name]) => !credentials.includes(name));
  return {
    isCredential: (name) => credentials.includes(name),
    credentialOf,
    missingCredentialOf: ownerIn(
      missing.map((key) => [key, key]),
      { asWhole: true },
    ),
    objectOf: ownerIn(ofObjects, { asWhole: true }),
  };
}

/** What a name stands for, by the first of these names that some API reads it as. */
function ownerIn(
  owners: [name: string, owner: string][],
  options?: { asWhole: boolean },
): (name: string) => string | undefined {
  const isAny = namesReadAs(
    owners.map(([name]) => name),
    options,
  );
  return (name) => (isAny(name) ? owners.find(([other]) => namesReadAs([other], options)(name))?.[1] : undefined);
}

/**
 * What is sent of a query parameter beside the names that are the server's own. A call sets none of these. What the
 * document has under one, as a default or because it requires it, is left out, and so is a property with the name of a
 * credential in an object of the server's. A property the document requires is no credential under another name.
 *
 * @returns `undefined` when nothing of the parameter is sent
 * @throws Error when the call gives a property that an API can read as a credential of the operation
 * @throws PublicMcpError (`INVALID_QUERY_PARAMETER`) when the call sets another name of the server's
 */
function withoutServersNames(
  tool: McpOpenAPITool,
  mapper: ParameterMapper,
  value: unknown,
  { isCredential, credentialOf, missingCredentialOf, objectOf }: ServersNames,
  onLeftOut?: OnLeftOut,
): unknown {
  const { inputKey, key } = mapper;
  const isServers = isInjected(tool, inputKey);
  const schema = tool.inputSchema?.properties?.[inputKey];
  const sent = sentNamesOf(mapper, value);
  const inObject = (name: string) =>
    `the value is left out, because the object injected for '${shortened(name)}' has it`;
  if (!isJsonObject(value) || sent === undefined) {
    const object = isServers ? undefined : objectOf(key);
    if (object === undefined) return value;
    if (!mapper.required && !isOneOf([specDefault(tool, inputKey)], value)) {
      throw refusedName(
        tool,
        key,
        `cannot be set in a call, because the server sends it: leave out the input '${inputKey}'`,
      );
    }
    onLeftOut?.({ inputKey }, inObject(object));
    return undefined;
  }

  const injected = injectedPropertiesOf(tool, inputKey);
  const required = new Set(isServers ? [] : requiredNamesOf(schema));
  const leftOut: string[] = [];
  for (const { property, name } of sent) {
    if (injected.has(property)) continue;
    const isDocuments = (): boolean =>
      isServers || canRequire(schema, property) || isOneOf(defaultsOf(schema, property), value[property]);
    const missing = namingOf(schema, property) === undefined ? missingCredentialOf(name) : undefined;
    if (missing !== undefined && !isDocuments()) throw queryCollision(tool, missing);
    const isOwnName = isServers || required.has(property);
    const credential = isOwnName && !isCredential(name) ? undefined : credentialOf(name);
    const object = isServers || credential !== undefined ? undefined : objectOf(name);
    if (credential === undefined && object === undefined) continue;
    if (!isDocuments()) {
      if (credential !== undefined) throw queryCollision(tool, credential);
      const shown = escapeControlCharacters(shortened(property));
      throw refusedName(tool, key, `cannot have the property '${shown}', because the server sends it: leave it out`);
    }
    leftOut.push(property);
    onLeftOut?.({ inputKey, property }, object === undefined ? CREDENTIAL_OF_THAT_NAME : inObject(object));
  }
  return leftOut.length === 0 ? value : withoutProperties(value, leftOut);
}

function isOneOf(values: unknown[], value: unknown): boolean {
  return values.some((other) => other !== undefined && JSON.stringify(other) === JSON.stringify(value));
}

function refusedName(
  tool: McpOpenAPITool,
  key: string,
  problem: string,
  place: 'Query' | 'Header' | 'Cookie' = 'Query',
): PublicMcpError {
  return new PublicMcpError(
    `${place} parameter '${key}' of operation '${tool.name}' ${problem}`,
    `INVALID_${place.toUpperCase()}_PARAMETER`,
    400,
  );
}

const CREDENTIAL_OF_THAT_NAME = 'the value is left out, because the server sends a credential of that name';

/** The names of the cookies in the text of a `Cookie` header. */
function cookieNamesIn(text: string): string[] {
  return text.split(';').map((pair) => pair.split('=', 1)[0].trim());
}

/**
 * Whether a header or cookie parameter is left out, because the request has a credential of its name. A value that the
 * server gives (`inputTransforms`) replaces the credential on purpose; one the document asks for never does.
 *
 * @throws PublicMcpError when the caller chose to give it
 */
function hasCredentialsName(
  tool: McpOpenAPITool,
  mapper: ParameterMapper,
  value: unknown,
  { credentials, isCallers, isChosen }: { credentials: Headers; isCallers: boolean; isChosen: boolean },
): boolean {
  const cookies = cookieNamesIn(credentials.get('cookie') ?? '');
  const sent = mapper.type === 'cookie' ? [mapper.key] : cookieNamesIn(String(value));
  const isCookie = mapper.type === 'cookie' || mapper.key.toLowerCase() === 'cookie';
  const takenCookie = sent.find((name) => name && cookies.includes(name));
  const isTaken = isCookie ? takenCookie !== undefined : credentials.has(mapper.key);
  if (!isTaken || isInjected(tool, mapper.inputKey)) return false;
  if (isCallers && isCookie && mapper.type === 'header') {
    const problem = `cannot have the cookie '${takenCookie}', because the server sends it: leave it out`;
    throw refusedName(tool, mapper.key, problem, 'Header');
  }
  if (!isChosen) return true;
  const problem = `cannot be set in a call, because the server sends it: leave out the input '${mapper.inputKey}'`;
  throw refusedName(tool, mapper.key, problem, isCookie ? 'Cookie' : 'Header');
}

/** The cookie-octets of RFC 6265: printable ASCII without a space, `"`, `,`, `;` and a backslash. */
const COOKIE_TEXT = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

function cookiePairOf(name: string, value: unknown): string {
  const text = coerceToString(value, name, 'security cookie');
  if (COOKIE_TEXT.test(text)) return `${name}=${text}`;
  throw new Error(
    `The credential for the cookie '${name}' has characters a cookie cannot carry. Give it percent-encoded, or leave ` +
      'out rawCookieCredentials.',
  );
}

/**
 * Append a cookie to the Cookie header.
 * Validates cookie name according to RFC 6265.
 *
 * @param headers - Headers object to modify
 * @param name - Cookie name
 * @param value - Cookie value (will be URI encoded)
 */
function appendCookie(headers: Headers, name: string, value: unknown, isAsGiven = false): void {
  // RFC 6265 cookie-name validation (simplified)
  if (!/^[\w!#$%&'*+\-.^`|~]+$/.test(name)) {
    throw new Error(`Invalid cookie name: '${name}'. Cookie names must be valid tokens.`);
  }

  const existing = headers.get('Cookie') || '';
  const cookiePair = isAsGiven
    ? cookiePairOf(name, value)
    : `${name}=${encodeURIComponent(coerceToString(value, name, 'cookie'))}`;
  const combined = existing ? `${existing}; ${cookiePair}` : cookiePair;
  headers.set('Cookie', combined);
}

/** A path, query, header or cookie parameter defined with a JSON media type (`content`), sent as its JSON text. */
export function isJsonContentParameter(mapper: ParameterMapper): boolean {
  const mediaType = mapper.serialization?.contentType?.split(';')[0]?.trim().toLowerCase();
  if (mapper.type === 'body' || mediaType === undefined) return false;
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

const OUTSIDE_PRINTABLE_ASCII = /[^ -~]/g;

/** The JSON text of a `content` parameter; a header writes non-ASCII characters as `\uXXXX`, the same JSON value. */
function jsonContentText(mapper: ParameterMapper, value: unknown): string {
  const jsonText = JSON.stringify(value);
  if (mapper.type !== 'header') return jsonText;
  return jsonText.replace(
    OUTSIDE_PRINTABLE_ASCII,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Whether the input gives a value for a parameter; `null` counts only for JSON content. */
export function isGiven(mapper: ParameterMapper, input: Record<string, unknown>): boolean {
  const value = Object.hasOwn(input, mapper.inputKey) ? input[mapper.inputKey] : undefined;
  return value === null ? isJsonContentParameter(mapper) : value !== undefined;
}

/** The input's value for a parameter, else the spec's `default` for a required one. */
function parameterInputValue(tool: McpOpenAPITool, mapper: ParameterMapper, input: Record<string, unknown>): unknown {
  if (isGiven(mapper, input)) return input[mapper.inputKey];
  return mapper.required ? specDefault(tool, mapper.inputKey) : undefined;
}

/**
 * A segment of a built path that is refused: `.` or `..`, or one that starts with `.;`, `..;` or the `;` of a value. A
 * value's own `;` is encoded (`%3B`).
 */
const REFUSED_SEGMENT = /^(?:\.{1,2}(?:$|;|%3b)|%3b)/i;

/** A start with a `;` that the template itself has before its first parameter (`/%3Bkind={id}`): the document's own text. */
const TEMPLATE_SEMICOLON = /^\.{0,2}(?:;|%3b)/i;

/** Whether filling `templateSegment` gave a refused segment that the template does not have by itself. */
function isAddedSegment(segment: string, templateSegment: string): boolean {
  if (!REFUSED_SEGMENT.test(segment) || segment === templateSegment) return false;
  return !TEMPLATE_SEMICOLON.test(templateSegment.split('{', 1)[0]);
}

/** Refuse a URL whose path parameters add a refused segment or leave the base path plus the template's literal prefix. */
function assertPathStaysOnOperation(tool: McpOpenAPITool, apiBaseUrl: string, resolvedPath: string, url: string) {
  const templatePath = tool.metadata.path;
  const templateSegments = templatePath.split('/');
  const addsRefusedSegment = resolvedPath
    .split('/')
    .some((segment, index) => isAddedSegment(segment, templateSegments[index] ?? ''));
  const literalPrefix = templatePath.split('{')[0] ?? '';
  if (new URL(url).origin !== new URL(apiBaseUrl).origin) {
    throw new Error(`The path of operation '${tool.name}' leads to another server than its base address`);
  }
  const expectedPathPrefix = new URL(`${apiBaseUrl}${literalPrefix}`).pathname;
  if (addsRefusedSegment || !new URL(url).pathname.startsWith(expectedPathPrefix)) {
    throw new PublicMcpError(
      `The path parameters of operation '${tool.name}' do not resolve to its path`,
      'INVALID_PATH_PARAMETER',
      400,
    );
  }
}

/** The spec's `default` for an input, which a required parameter the model left out is sent with. */
function specDefault(tool: McpOpenAPITool, inputKey: string): unknown {
  const property = tool.inputSchema.properties?.[inputKey];
  return typeof property === 'object' ? property.default : undefined;
}

/** Options for {@link buildRequest} */
export interface BuildRequestOptions {
  /**
   * Send a `/` in a path parameter's value as `%2F` instead of refusing the value, for an API whose ids contain one.
   * A `\` and an empty, `.` or `..` segment stay refused.
   * @default false
   */
  allowPathSlashes?: boolean;
  /**
   * Send a cookie credential as it is given instead of percent-encoded.
   * @default false
   */
  rawCookieCredentials?: boolean;
}

/**
 * Build HTTP request from OpenAPI tool and input parameters
 *
 * @param tool - OpenAPI tool definition with mapper
 * @param input - User input parameters
 * @param security - Resolved security (headers, query params, etc.)
 * @param baseUrl - API base URL
 * @param options - Options
 * @returns Request configuration ready for fetch
 * @throws PublicMcpError (`INVALID_PATH_PARAMETER`) for a path parameter that is empty, `.` or `..`, starts with `;`, `.;`
 * or `..;`, or holds `/` or `\`, and (`INVALID_QUERY_PARAMETER`) for a query parameter, or a property of one, that is
 * sent under a name of an object an input transform fills
 */
export function buildRequest(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  security: Awaited<ReturnType<SecurityResolver['resolve']>>,
  baseUrl: string,
  options: BuildRequestOptions = {},
): RequestConfig {
  return requestOf(tool, input, security, baseUrl, options);
}

/** {@link buildRequest}, which tells of each value that is left out of the query, the headers or the cookies. */
export function requestOf(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  security: Awaited<ReturnType<SecurityResolver['resolve']>>,
  baseUrl: string,
  options: BuildRequestOptions,
  onLeftOut?: OnLeftOut,
): RequestConfig {
  // Normalize base URL by removing trailing slash to prevent double slashes
  // Validate server URL from OpenAPI spec to prevent SSRF attacks
  const rawBaseUrl = tool.metadata.servers?.[0]?.url || baseUrl;
  validateBaseUrl(rawBaseUrl); // Throws if invalid protocol (e.g., file://, javascript:)
  // Use a non-regex trim — `/\/+$/` is polynomial on inputs with many
  // trailing slashes (CodeQL js/polynomial-redos). `trimTrailing` is the
  // shared safe-pattern helper from @frontmcp/utils.
  const apiBaseUrl = trimTrailing(rawBaseUrl, '/');
  let path = tool.metadata.path;
  const queryParams = new URLSearchParams();
  const headers = new Headers({
    accept: 'application/json',
    ...security.headers,
  });
  let body: Record<string, unknown> | undefined;
  let wholeBody: WholeBody | undefined;

  const serversNames = serversNamesOf(tool, input, Object.keys(security.query));

  const credentials = new Headers(security.headers);
  for (const [name, value] of Object.entries(security.cookies ?? {})) appendCookie(credentials, name, value);

  // Process each mapper entry
  for (const mapper of tool.mapper) {
    // Skip security parameters (already handled by SecurityResolver)
    if (mapper.security) continue;

    const jsonContent = isJsonContentParameter(mapper);
    const value = parameterInputValue(tool, mapper, input);

    // Check required parameters
    if (value === undefined || (value === null && !jsonContent)) {
      // The object the server fills sends the name
      const isInObject = mapper.type === 'query' && isInjected(tool, mapper.inputKey);
      if (mapper.required && !(isInObject && serversNames.objectOf(mapper.key) !== undefined)) {
        throw new InvalidInputError(
          `Required ${mapper.type} parameter '${mapper.key}' (input: '${mapper.inputKey}') is missing for operation '${tool.name}'`,
        );
      }
      continue;
    }

    const parameterValue = jsonContent ? jsonContentText(mapper, value) : value;
    if (mapper.type === 'header' || mapper.type === 'cookie') {
      const { inputKey } = mapper;
      const isCallers = isGiven(mapper, input);
      const isChosen = isCallers && !mapper.required && !isOneOf([specDefault(tool, inputKey)], value);
      if (hasCredentialsName(tool, mapper, parameterValue, { credentials, isCallers, isChosen })) {
        if (isCallers) onLeftOut?.({ inputKey }, CREDENTIAL_OF_THAT_NAME);
        continue;
      }
    }

    // Apply parameter to correct location
    switch (mapper.type) {
      case 'path': {
        const pathValue = coerceToString(parameterValue, mapper.key, 'path');
        const problem = pathParameterProblem(pathValue, { allowSlashes: options.allowPathSlashes });
        if (problem) {
          throw new PublicMcpError(
            `Path parameter '${mapper.key}' of operation '${tool.name}' ${problem}`,
            'INVALID_PATH_PARAMETER',
            400,
          );
        }
        // Use replaceAll to handle duplicate path parameters (e.g., /users/{id}/posts/{id})
        path = path.replaceAll(`{${mapper.key}}`, encodeURIComponent(pathValue));
        break;
      }

      case 'query': {
        const sent = withoutServersNames(tool, mapper, parameterValue, serversNames, onLeftOut);
        if (sent === undefined) break;
        for (const [queryName, queryValue] of serializeQueryParameter(mapper, sent)) {
          queryParams.append(queryName, queryValue);
        }
        break;
      }

      case 'header': {
        const headerValue = coerceToString(parameterValue, mapper.key, 'header');
        // Validate header values for injection attacks
        // Check for: CR, LF, null byte, form feed, vertical tab

        // eslint-disable-next-line no-control-regex
        if (/[\r\n\x00\f\v]/.test(headerValue)) {
          throw new PublicMcpError(
            `Invalid header value for '${mapper.key}': contains control characters (possible header injection attack)`,
            'INVALID_HEADER_VALUE',
            400,
          );
        }
        headers.set(mapper.key, headerValue);
        break;
      }

      case 'cookie':
        appendCookie(headers, mapper.key, parameterValue);
        break;

      case 'body':
        if (mapper.wholeBody && isJsonObject(value)) {
          body = value;
          break;
        }
        if (!body) body = {};
        // A field that the server fills is in no list or text: such a value stays a field, which the API refuses
        if (injectedPropertiesOf(tool, mapper.inputKey).size === 0) wholeBody = wholeBodyOf(mapper);
        Object.defineProperty(body, mapper.key, { value, enumerable: true, writable: true, configurable: true });
        break;

      default:
        throw new Error(
          `Unknown mapper type '${(mapper as { type: string }).type}' for parameter '${mapper.key}' in operation '${
            tool.name
          }'`,
        );
    }
  }

  // Add query parameters from security (e.g., API keys in query string)
  // Detect collisions with user-provided query params (security params take precedence)
  Object.entries(security.query).forEach(([key, value]) => {
    if (queryParams.has(key)) {
      // Security params override user params, but warn about potential misconfiguration
      throw queryCollision(tool, key);
    }
    queryParams.set(key, coerceToString(value, key, 'security query'));
  });

  // Add cookies from a security context
  if (security.cookies && Object.keys(security.cookies).length > 0) {
    Object.entries(security.cookies).forEach(([key, value]) => {
      appendCookie(headers, key, value, options.rawCookieCredentials);
    });
  }

  // Ensure all path parameters are resolved
  if (path.includes('{')) {
    throw new InvalidInputError(`Failed to resolve all path parameters in ${path} for operation ${tool.name}`);
  }

  // Build final URL
  const queryString = queryParams.toString();
  const url = `${apiBaseUrl}${path}${queryString ? `?${queryString}` : ''}`;
  assertPathStaysOnOperation(tool, apiBaseUrl, path, url);

  return { url, headers, body, ...(wholeBody && { wholeBody }) };
}

/**
 * Apply custom headers to request
 *
 * @param headers - Current headers
 * @param additionalHeaders - Additional static headers to add
 */
export function applyAdditionalHeaders(headers: Headers, additionalHeaders?: Record<string, string>): void {
  if (!additionalHeaders) return;

  Object.entries(additionalHeaders).forEach(([key, value]) => {
    headers.set(key, value);
  });
}

/**
 * Options for response parsing
 */
export interface ParseResponseOptions {
  /** Maximum response size in bytes (default: 10MB) */
  maxResponseSize?: number;
}

/** Default max response size: 10MB */
const DEFAULT_MAX_RESPONSE_SIZE = 10 * 1024 * 1024;

/**
 * Structured response from OpenAPI tool execution.
 * Always includes status and ok flag for consistent error handling.
 */
export interface OpenApiResponse {
  /** HTTP status code */
  status: number;
  /** Whether the response was successful (2xx status) */
  ok: boolean;
  /** Response data (parsed JSON or text) */
  data?: unknown;
  /** Error message for non-ok responses */
  error?: string;
}

/**
 * Parse API response based on content type.
 * Returns structured response with status code - does NOT throw on error responses.
 *
 * @param response - Fetch response
 * @param options - Optional parsing options
 * @returns Structured response with status, ok flag, and data or error
 */
export async function parseResponse(response: Response, options?: ParseResponseOptions): Promise<OpenApiResponse> {
  const maxSize = options?.maxResponseSize ?? DEFAULT_MAX_RESPONSE_SIZE;

  // Check Content-Length header first to avoid loading huge responses
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const length = parseInt(contentLength, 10);
    // Check for NaN, Infinity (from very large numbers), and actual size limit
    if (!isNaN(length) && isFinite(length) && length > maxSize) {
      throw new Error(`Response size (${length} bytes) exceeds maximum allowed (${maxSize} bytes)`);
    }
    // If length is Infinity or NaN, we'll catch it in the actual byte size check below
  }

  // Read the body and stop as soon as it passes the limit (Content-Length may be missing or wrong)
  let text: string;
  try {
    text = await readTextWithLimit(response, maxSize);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw new Error(`Response size exceeds maximum allowed (${maxSize} bytes)`, { cause: error });
    }
    throw error;
  }

  // Parse response body
  const contentType = response.headers.get('content-type');
  let data: unknown;

  if (contentType?.toLowerCase().includes('application/json')) {
    try {
      data = JSON.parse(text);
    } catch {
      // Invalid JSON, return as text (don't log to console in production)
      data = text;
    }
  } else {
    // Return text for non-JSON responses
    data = text;
  }

  // Return structured response - don't throw on error status codes
  if (!response.ok) {
    return {
      status: response.status,
      ok: false,
      data,
      error:
        typeof data === 'object' && data !== null && 'message' in data
          ? String((data as { message: unknown }).message)
          : typeof data === 'string'
            ? data
            : `HTTP ${response.status} error`,
    };
  }

  return {
    status: response.status,
    ok: true,
    data,
  };
}
