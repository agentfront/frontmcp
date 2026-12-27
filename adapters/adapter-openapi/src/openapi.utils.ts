import { readTextWithLimit, ResponseTooLargeError } from '@frontmcp/utils';

export { buildRequest, type BuildRequestOptions, type RequestConfig, type RequestHead } from './openapi.request';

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
  /** Response data (parsed JSON or text), `null` for an answer without a body */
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

  if (response.body === null) {
    // 204, 205 and the answer to HEAD have no body
    data = null;
  } else if (contentType?.toLowerCase().includes('application/json')) {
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
