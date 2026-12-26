import type { McpOpenAPITool, ParameterMapper, SecurityResolver } from 'mcp-from-openapi';

import { PublicMcpError } from '@frontmcp/sdk';
import {
  pathParameterProblem,
  readTextWithLimit,
  ResponseTooLargeError,
  trimTrailing,
  validateBaseUrl,
} from '@frontmcp/utils';

/**
 * Request configuration for building HTTP requests
 */
export interface RequestConfig {
  url: string;
  headers: Headers;
  body?: Record<string, unknown>;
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
    if (Array.isArray(value)) {
      throw new Error(`${location} parameter '${paramName}' cannot be an array`);
    }
    throw new Error(`${location} parameter '${paramName}' cannot be an object`);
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

/**
 * Append a cookie to the Cookie header.
 * Validates cookie name according to RFC 6265.
 *
 * @param headers - Headers object to modify
 * @param name - Cookie name
 * @param value - Cookie value (will be URI encoded)
 */
function appendCookie(headers: Headers, name: string, value: unknown): void {
  // RFC 6265 cookie-name validation (simplified)
  if (!/^[\w!#$%&'*+\-.^`|~]+$/.test(name)) {
    throw new Error(`Invalid cookie name: '${name}'. Cookie names must be valid tokens.`);
  }

  const existing = headers.get('Cookie') || '';
  const cookiePair = `${name}=${encodeURIComponent(coerceToString(value, name, 'cookie'))}`;
  const combined = existing ? `${existing}; ${cookiePair}` : cookiePair;
  headers.set('Cookie', combined);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
 * or `..;`, or holds `/` or `\`
 */
export function buildRequest(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  security: Awaited<ReturnType<SecurityResolver['resolve']>>,
  baseUrl: string,
  options: BuildRequestOptions = {},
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

  // Process each mapper entry
  for (const mapper of tool.mapper) {
    // Skip security parameters (already handled by SecurityResolver)
    if (mapper.security) continue;

    const jsonContent = isJsonContentParameter(mapper);
    const value = parameterInputValue(tool, mapper, input);

    // Check required parameters
    if (value === undefined || (value === null && !jsonContent)) {
      if (mapper.required) {
        throw new Error(
          `Required ${mapper.type} parameter '${mapper.key}' (input: '${mapper.inputKey}') is missing for operation '${tool.name}'`,
        );
      }
      continue;
    }

    const parameterValue = jsonContent ? jsonContentText(mapper, value) : value;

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

      case 'query':
        for (const [queryName, queryValue] of serializeQueryParameter(mapper, parameterValue)) {
          queryParams.append(queryName, queryValue);
        }
        break;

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
      appendCookie(headers, key, value);
    });
  }

  // Ensure all path parameters are resolved
  if (path.includes('{')) {
    throw new Error(`Failed to resolve all path parameters in ${path} for operation ${tool.name}`);
  }

  // Build final URL
  const queryString = queryParams.toString();
  const url = `${apiBaseUrl}${path}${queryString ? `?${queryString}` : ''}`;
  assertPathStaysOnOperation(tool, apiBaseUrl, path, url);

  return { url, headers, body };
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
