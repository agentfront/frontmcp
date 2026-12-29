/**
 * Errors of the MCP files extension (`io.modelcontextprotocol/files`, experimental). A refused file answers with an
 * `isError` result and the tool does not run; a bad or reused `requestState` is `-32602`; an undeclared `upload` is
 * `-32021` (`MissingClientCapabilityError`).
 */
import type { UploadTarget } from '@frontmcp/protocol';

import { PublicMcpError, ToolError } from './mcp.error';
import { requestStateOf, settleStateOf, type RequestStateSource } from './mrtr.error';

/** Why a file was refused, as the result's `_meta.code`. */
export type FileRefusalCode =
  | 'FILE_REFUSED'
  | 'FILE_TOO_LARGE'
  | 'FILE_TYPE_REFUSED'
  | 'FILE_NOT_UPLOADED'
  | 'FILE_CHECK_FAILED'
  | 'UPLOAD_NOT_CHECKED'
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
  readonly #state: string | RequestStateSource;

  constructor(
    public readonly uploads: UploadTarget[],
    state: string | RequestStateSource,
  ) {
    super('File upload required', 'UPLOAD_REQUIRED', 200);
    this.#state = state;
  }

  get requestState(): string {
    return requestStateOf(this.#state);
  }

  /** To await before the answer is built (see `InputRequiredSignal.settle`). */
  settle(): Promise<void> {
    return settleStateOf(this.#state);
  }
}
