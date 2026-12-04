/**
 * What `this.callTool()` rejects with when the tool it called failed: a `CalledToolError` that names that tool and
 * carries its error, so an uncaught failure answers as the caller's own failure, saying which tool failed and why,
 * instead of reading as if the caller's own arguments were wrong.
 *
 * A signal the client or the user must handle (input required, credentials or authorization required, a missing
 * client capability, task augmentation, the elicitation fallback) is not a failure of the caller: it passes through
 * `this.callTool()` unwrapped, at any depth of nested calls, so the client still sees it. The codes are listed once,
 * in {@link CALL_TOOL_PASS_THROUGH_CODES}.
 *
 * @module errors/called-tool
 */

import { isFrontMcpError } from '@frontmcp/utils';

import { answeringErrorOf } from './mcp-answer';
import { MCP_ERROR_CODES, McpError } from './mcp.error';

/**
 * The codes of the signals `this.callTool()` passes through unwrapped: what the client or the user has to handle,
 * not a failure of the calling tool.
 */
export const CALL_TOOL_PASS_THROUGH_CODES: ReadonlySet<string> = new Set([
  // A request for client input (protocol 2026-07-28): the dispatcher answers `input_required`
  'INPUT_REQUIRED',
  // The user must connect a provider or authorize an app
  'TOOL_CREDENTIALS_REQUIRED',
  'AUTHORIZATION_REQUIRED',
  // `-32021`: the client must declare a capability
  'MISSING_REQUIRED_CLIENT_CAPABILITY',
  // The client must call the tool as a task, or must not
  'TASK_AUGMENTATION_REQUIRED',
  'TASK_AUGMENTATION_NOT_SUPPORTED',
  // The call-tool flow asks the model to collect the user's answer (`sendElicitationResult`)
  'ELICITATION_FALLBACK',
]);

/**
 * Whether `this.callTool()` passes an error through unwrapped: a FrontMCP error (from this copy of the SDK or
 * another, recognised by its brand) whose code is one of {@link CALL_TOOL_PASS_THROUGH_CODES}.
 */
export function passesThroughCallTool(error: unknown): boolean {
  return isFrontMcpError(error) && CALL_TOOL_PASS_THROUGH_CODES.has(error.code);
}

/** Whether an error is a {@link CalledToolError}, from this copy of the SDK or another. */
export function isCalledToolError(error: unknown): error is CalledToolError {
  return isFrontMcpError(error) && error.code === 'CALLED_TOOL_FAILED';
}

/**
 * A tool called with `this.callTool()` failed (`CALLED_TOOL_FAILED`).
 *
 * - `cause` is the error the called tool failed with: the one it passed to `this.fail()` or threw (a plain `Error`
 *   arrives as the `ToolExecutionError` that wraps it), or the error of the flow around it (`TOOL_NOT_FOUND`,
 *   `INVALID_INPUT`, a guard's limit, ...).
 * - `innerCode` is that error's code and `innerTool` the name the caller called. Both reach the client in `_meta`
 *   (`data` outside `tools/call`) when the failure is not caught.
 * - The message names the called tool and, when its error is public, says why; an internal error stays masked in
 *   production, as it would be had the called tool been called by the client.
 */
export class CalledToolError extends McpError {
  readonly code = 'CALLED_TOOL_FAILED';
  /** Public when the called tool's error is: its public message is then part of this one. */
  readonly isPublic: boolean;
  /** The calling tool's own code failed: `-32603` where the answer is a JSON-RPC error. */
  readonly statusCode = 500;
  readonly mcpErrorCode = MCP_ERROR_CODES.INTERNAL_ERROR;
  /** The name the caller passed to `this.callTool()`. */
  readonly innerTool: string;
  /** The code of the error the called tool failed with. */
  readonly innerCode: string;
  override readonly developmentHint?: string;
  private readonly publicMessage: string;

  /**
   * @param innerTool The name the caller passed to `this.callTool()`.
   * @param cause What the call failed with, unwrapped from the `FlowControl` of `this.fail()`.
   */
  constructor(innerTool: string, cause: unknown) {
    const inner = answeringErrorOf(cause, { method: 'tools/call', stage: 'framework', entryName: innerTool });
    const prefix = `Tool "${innerTool}" failed`;
    super(`${prefix}: ${inner.message}`);
    this.cause = cause;
    this.innerTool = innerTool;
    this.innerCode = inner.code;
    this.isPublic = inner.isPublic;
    this.developmentHint = inner.isPublic ? undefined : inner.developmentHint;
    this.publicMessage = inner.isPublic
      ? `${prefix}: ${inner.getPublicMessage()}`
      : `${prefix}. Please contact support with error ID: ${this.errorId}`;
  }

  getPublicMessage(): string {
    return this.publicMessage;
  }

  /** The called tool's own message, and its error ID, for the log. */
  override getInternalMessage(): string {
    const inner = this.cause as { getInternalMessage?: () => string; errorId?: unknown; message?: unknown } | undefined;
    const innerId = typeof inner?.errorId === 'string' ? ` (inner error ID: ${inner.errorId})` : '';
    const detail = typeof inner?.getInternalMessage === 'function' ? inner.getInternalMessage() : undefined;
    // A wrapping error's internal message adds what it wraps (the original error's stack)
    return detail && detail !== inner?.message ? `${this.message}${innerId}\n${detail}` : `${this.message}${innerId}`;
  }

  override publicData(): { innerCode: string; innerTool: string } {
    return { innerCode: this.innerCode, innerTool: this.innerTool };
  }
}
