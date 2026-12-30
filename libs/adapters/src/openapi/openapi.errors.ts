import { InternalMcpError } from '@frontmcp/sdk';
import { shownAddress, withoutAddress } from '@frontmcp/utils';

/**
 * Thrown when fetching the OpenAPI spec from a remote URL fails with a non-ok HTTP status.
 */
export class OpenAPIFetchError extends InternalMcpError {
  constructor(url: string, status: number, statusText: string) {
    super(
      `OpenAPI spec fetch failed from "${shownAddress(url)}": ${status} ${withoutAddress(statusText, url)}`,
      'OPENAPI_FETCH_FAILED',
    );
  }
}
