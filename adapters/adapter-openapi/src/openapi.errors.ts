import { InternalMcpError, PublicMcpError } from '@frontmcp/sdk';
import { shownAddress } from '@frontmcp/utils';

/**
 * Thrown when fetching the OpenAPI spec from a remote URL fails with a non-ok HTTP status.
 */
export class OpenAPIFetchError extends InternalMcpError {
  constructor(url: string, status: number, statusText: string) {
    super(`OpenAPI spec fetch failed from "${shownAddress(url)}": ${status} ${statusText}`, 'OPENAPI_FETCH_FAILED');
  }
}

/**
 * The API answered an operation with a non-2xx status. The tool answers with an `isError` result whose text is the
 * status, error and body, and whose `_meta` is `{ code: 'OPENAPI_UPSTREAM_ERROR', status, errorId, timestamp }`.
 */
export class OpenApiUpstreamError extends PublicMcpError {
  /** The HTTP status the API answered with. */
  readonly upstreamStatus: number;

  constructor(toolName: string, upstreamStatus: number) {
    super(`The API answered ${toolName} with status ${upstreamStatus}`, 'OPENAPI_UPSTREAM_ERROR', 502);
    this.upstreamStatus = upstreamStatus;
  }

  override publicData(): { status: number } {
    return { status: this.upstreamStatus };
  }
}

/**
 * The API answered an operation with a redirect, which is not followed so the credentials the adapter injects stay
 * with the API: `_meta` is `{ code: 'OPENAPI_REDIRECT_NOT_FOLLOWED', status, errorId, timestamp }`.
 */
export class OpenApiRedirectNotFollowedError extends PublicMcpError {
  /** The HTTP status of the redirect (0 for a browser runtime's `opaqueredirect`). */
  readonly upstreamStatus: number;

  constructor(toolName: string, upstreamStatus: number) {
    super(
      `The API answered ${toolName} with a redirect (${upstreamStatus}), which is not followed`,
      'OPENAPI_REDIRECT_NOT_FOLLOWED',
      502,
    );
    this.upstreamStatus = upstreamStatus;
  }

  override publicData(): { status: number } {
    return { status: this.upstreamStatus };
  }
}
