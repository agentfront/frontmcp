// file: libs/sdk/src/skill/errors/skill-resource-not-found.error.ts

import { MCP_ERROR_CODES, ResourceNotFoundError } from '../../errors';

/**
 * A `skill://` URI that serves nothing this caller may read: no such skill or file, or a skill the caller may not see.
 * SEP-2640 answers it with `-32602` (invalid params) on every protocol revision, so a hidden skill reads as unknown.
 */
export class SkillResourceNotFoundError extends ResourceNotFoundError {
  override readonly mcpErrorCode = MCP_ERROR_CODES.INVALID_PARAMS;
}
