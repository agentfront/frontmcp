/**
 * Errors of the MCP files extension (`io.modelcontextprotocol/files`, experimental). A refused file answers with an
 * `isError` result and the tool does not run; a bad or reused `requestState` is `-32602`; an undeclared `upload` is
 * `-32021` (`MissingClientCapabilityError`).
 */
import type { UploadTarget } from '@frontmcp/protocol';

import { PublicMcpError, ToolError } from './mcp.error';

/** Why a file was refused, as the result's `_meta.code`. */
export type FileRefusalCode =
  | 'FILE_REFUSED'
  | 'FILE_TOO_LARGE'
  | 'FILE_TYPE_REFUSED'
  | 'FILE_NOT_UPLOADED'
  | 'FILE_CHECK_FAILED'
  | 'FILES_NOT_ACCEPTED';

/**
 * A file the server can't take, or whose bytes failed a check: an `isError` result, and the tool does not run. Its
 * message never carries a target, `requestState` or file bytes.
 */
export class FileRefusedError extends ToolError {
  constructor(message: string, code: FileRefusalCode = 'FILE_REFUSED', fileId?: string) {
    super(message, { code, ...(fileId !== undefined && { data: { fileId } }) });
  }
}

/**
 * The `upload_required` answer of a `tools/call` (protocol 2026-07-28): the targets the client sends the bytes to,
 * and the `requestState` it echoes on the retry. A control-flow signal, answered by the dispatcher.
 */
export class UploadRequiredSignal extends PublicMcpError {
  constructor(
    public readonly uploads: UploadTarget[],
    public readonly requestState: string,
  ) {
    super('File upload required', 'UPLOAD_REQUIRED', 200);
  }
}
