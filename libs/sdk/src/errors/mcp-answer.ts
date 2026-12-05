/**
 * One error contract: the answer every error gets, on every path.
 *
 * `toMcpAnswer(error, { method, protocolVersion, stage })` decides what a client receives for an error: an
 * `isError: true` result (a tool execution error, `tools/call` only), a JSON-RPC error, or, for a tool, resource or
 * prompt that asks the client for input under protocol 2026-07-28, the signal the dispatcher turns into an
 * `input_required` result. `tools/call`, resources, prompts, the list and completion handlers, tasks and the task
 * runner, skills, events and the 2026-07-28 dispatcher all answer through it, so an error class answers the same
 * wherever it is raised and whether it is thrown or passed to `this.fail()`.
 *
 * - **The class decides.** A FrontMCP error keeps its own `code` (`_meta.code` / `data.code`); its JSON-RPC code is
 *   its `toJsonRpcError()` code, else its `mcpErrorCode`, else its status's (`jsonRpcCodeForStatus`); its `outcome`
 *   says whether `tools/call` answers it as a result or a protocol error.
 * - **Masked everywhere.** An internal error's message is masked in production on every path; each answered error is
 *   logged once, with the `errorId` the client sees.
 * - **Recognised by brand.** A FrontMCP error is one with `Symbol.for('frontmcp.error')` and a string `code`, so an
 *   error from another copy of the SDK in the process answers the same.
 *
 * @module errors/mcp-answer
 */

import type { CallToolResult, InputRequests } from '@frontmcp/protocol';
import { escapeControlCharacters, isFrontMcpError, isProduction } from '@frontmcp/utils';

import { FlowControl } from '../common/interfaces/flow.interface';
import {
  answerDataOf,
  answerMessageOf,
  errorResultOf,
  InternalMcpError,
  isClientFacingError,
  jsonRpcCodeOf,
  MCP_ERROR_CODES,
  PromptExecutionError,
  ResourceReadError,
  toMcpError,
  ToolExecutionError,
  type AnswerableError,
  type ErrorAnswerData,
  type McpError,
} from './mcp.error';

/** The first protocol revision that answers a missing resource with `-32602` instead of `-32002`. */
const FIRST_MODERN_PROTOCOL_VERSION = '2026-07-28';

/** Where the error was raised: an entry's own code (`execute()`), or a hook or framework stage around it. */
export type ErrorStage = 'execute' | 'framework';

/** What `toMcpAnswer` needs to know about the request that failed. */
export interface McpAnswerContext {
  /** The JSON-RPC method that failed, e.g. `'tools/call'`. Only `tools/call` has `isError` results. */
  method: string;
  /**
   * The request's protocol revision. On `2026-07-28` and later `-32002` (resource not found) is `-32602`; on a
   * 2025-era session the transport sends `-32002`. Defaults to a 2025-era session.
   */
  protocolVersion?: string;
  /**
   * `'execute'` when the error came out of the entry's own code: an error that is not a FrontMCP error becomes the
   * entry kind's execution error (`TOOL_EXECUTION_ERROR`, `RESOURCE_READ_ERROR`, `PROMPT_EXECUTION_FAILED`).
   * Otherwise (the default) it is `SERVER_ERROR`.
   */
  stage?: ErrorStage;
  /** The tool, resource or prompt the request names, for the execution error's message. */
  entryName?: string;
  /** Whether to show an internal error's own message and the stack. Defaults to `!isProduction()`. */
  isDevelopment?: boolean;
  /** Logs the answered error once, with its `errorId`. */
  logger?: AnswerLogger;
  /** Context logged next to the error. */
  logContext?: Record<string, unknown>;
}

/** The logger `toMcpAnswer` logs an answered error to. */
export interface AnswerLogger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** A JSON-RPC error body, as a client receives it. */
export interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: ErrorAnswerData | Record<string, unknown>;
}

/** An `isError: true` tool result. */
export interface ToolErrorResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
  _meta: ErrorAnswerData;
}

/** A request for input the client must answer (protocol 2026-07-28): not a failure, answered by the dispatcher. */
export interface InputRequiredLike extends Error {
  readonly code: 'INPUT_REQUIRED';
  readonly inputRequests: InputRequests;
  readonly requestState: string;
}

/** The text of a tool result's text blocks, one per line. */
export function resultTextOf(result: Pick<CallToolResult, 'content'>): string {
  return result.content.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n');
}

/** A request for client input (`InputRequiredSignal`), from this copy of the SDK or another. */
export function isInputRequired(error: unknown): error is InputRequiredLike {
  return (
    isFrontMcpError(error) &&
    error.code === 'INPUT_REQUIRED' &&
    typeof (error as Partial<InputRequiredLike>).inputRequests === 'object'
  );
}

/**
 * The error a failed flow stands for: the one passed to `this.fail()`, or an internal error for any other early
 * exit. Other errors are returned as they are.
 */
export function failureOf(error: unknown): unknown {
  if (!(error instanceof FlowControl)) return error;
  const original = (error as { originalError?: unknown }).originalError;
  if (error.type === 'fail' && original !== undefined) return original;
  return new InternalMcpError(`Flow ended with: ${error.type}`);
}

/**
 * What an entry's execute stage rethrows for an error out of the entry's own code, thrown or passed to
 * `this.fail()`: a FrontMCP error as it is (it keeps its own code), and anything else wrapped by `wrap` in the entry
 * kind's execution error. A `this.fail(error)` stays a `FlowControl` failure, carrying the wrapped error.
 */
export function entryFailure(error: unknown, wrap: (cause: Error | undefined) => McpError): unknown {
  if (error instanceof FlowControl) {
    const original = (error as { originalError?: unknown }).originalError;
    if (error.type !== 'fail' || original === undefined || isClientFacingError(original)) return error;
    const wrapped = wrap(original instanceof Error ? original : new Error(String(original)));
    const failed = new FlowControl('fail', { error: wrapped.message }, error.message);
    (failed as { originalError?: Error }).originalError = wrapped;
    failed.stack = error.stack;
    return failed;
  }
  if (isClientFacingError(error)) return error;
  return wrap(error instanceof Error ? error : undefined);
}

/** A JSON-RPC error already built: a protocol `McpError`, or a stored task outcome replayed by `tasks/result`. */
export interface BuiltProtocolError extends Error {
  readonly code: number;
  readonly data?: unknown;
}

/** What a client receives for an error. */
export type McpAnswer =
  | { outcome: 'result'; error: McpError | AnswerableError; result: CallToolResult & ToolErrorResult }
  | {
      outcome: 'protocol';
      error: McpError | AnswerableError | BuiltProtocolError;
      jsonRpc: JsonRpcErrorBody;
      /** The HTTP status where the transport answers at HTTP level: 400 for a missing client capability, else 200. */
      httpStatus: number;
    }
  | { outcome: 'signal'; signal: InputRequiredLike };

/** An SDK error (from this copy or another): branded, with the methods an answer is built from. */
function isAnswerable(error: unknown): error is AnswerableError {
  return (
    isFrontMcpError(error) &&
    typeof (error as Partial<AnswerableError>).getPublicMessage === 'function' &&
    typeof (error as Partial<AnswerableError>).isPublic === 'boolean' &&
    typeof (error as Partial<AnswerableError>).statusCode === 'number' &&
    typeof (error as Partial<AnswerableError>).errorId === 'string'
  );
}

/** The execution error of the entry kind a method runs, wrapping an error that is not FrontMCP's. */
function executionErrorOf(method: string, entryName: string, cause: unknown): McpError {
  const original = cause instanceof Error ? cause : new Error(String(cause));
  if (method === 'resources/read') return new ResourceReadError(entryName, original);
  if (method === 'prompts/get') return new PromptExecutionError(entryName, original);
  return new ToolExecutionError(entryName, original);
}

/**
 * The FrontMCP error an error answers as: a FrontMCP error as it is (another copy's included); a guard error, an
 * authorities refusal or an `@frontmcp/auth` error under its own code; anything else, the entry's execution error
 * when it came out of the entry's own code, else `SERVER_ERROR`.
 */
export function answeringErrorOf(error: unknown, context: Pick<McpAnswerContext, 'method' | 'stage' | 'entryName'>) {
  if (isAnswerable(error)) return error;
  if (context.stage === 'execute' && !isFrontMcpError(error)) {
    return executionErrorOf(context.method, context.entryName ?? 'unknown', error);
  }
  return toMcpError(error);
}

const LOGGED_ERRORS = Symbol.for('@frontmcp/sdk/answered-errors');

/** The errors already logged, on `globalThis` so another copy of the SDK does not log one again. */
function loggedErrors(): WeakSet<object> {
  const host = globalThis as typeof globalThis & { [LOGGED_ERRORS]?: WeakSet<object> };
  host[LOGGED_ERRORS] ??= new WeakSet<object>();
  return host[LOGGED_ERRORS];
}

/** Log an answered error once: an internal one as an error, a public one as a warning, with its `errorId`. */
function logOnce(error: AnswerableError, context: McpAnswerContext, isDevelopment: boolean): void {
  const { logger } = context;
  if (!logger || loggedErrors().has(error)) return;
  loggedErrors().add(error);
  const internalMessage =
    typeof (error as unknown as { getInternalMessage?: () => string }).getInternalMessage === 'function'
      ? (error as unknown as { getInternalMessage: () => string }).getInternalMessage()
      : error.message;
  const meta = {
    ...context.logContext,
    method: context.method,
    errorId: error.errorId,
    code: error.code,
    ...(isDevelopment && error.stack ? { stack: error.stack } : {}),
  };
  // An error's message can carry a caller's or a remote server's text: it stays on one line of the log
  const line = escapeControlCharacters(internalMessage);
  if (error.isPublic) logger.warn(`Public error: ${line}`, meta);
  else logger.error(`Internal error: ${line}`, meta);
}

/** Whether a protocol revision answers a missing resource with `-32602` (2026-07-28 and later). */
function isModernProtocol(protocolVersion: string | undefined): boolean {
  return protocolVersion !== undefined && protocolVersion >= FIRST_MODERN_PROTOCOL_VERSION;
}

/**
 * A JSON-RPC error already built, answered with its own code and data: a protocol `McpError` (a remote server's),
 * or an error with a numeric `code` and `toJsonRpcError()` (a task's stored outcome, replayed by `tasks/result`).
 */
function isBuiltProtocolError(error: unknown): error is BuiltProtocolError {
  // Read by shape, so the errors module never loads the protocol package (a browser bundle keeps it out of the
  // initial chunk): a protocol McpError has a numeric code, as a stored task outcome does
  if (!(error instanceof Error) || isFrontMcpError(error)) return false;
  const candidate = error as { code?: unknown; toJsonRpcError?: unknown };
  return (
    typeof candidate.code === 'number' &&
    Number.isSafeInteger(candidate.code) &&
    (typeof candidate.toJsonRpcError === 'function' || error.name === 'McpError' || error.name === 'ProtocolError')
  );
}

function protocolAnswerOf(error: BuiltProtocolError, context: McpAnswerContext): McpAnswer {
  // The v1-compatible McpError prefixes its message with "MCP error <code>: "; the code is in the body already
  const message = error.message.replace(/^MCP error -?\d+: /, '');
  const code = withProtocolCode(error.code, context.protocolVersion);
  const data = (error as { data?: unknown }).data;
  return {
    outcome: 'protocol',
    error,
    jsonRpc: { code, message, ...(data !== undefined ? { data: data as Record<string, unknown> } : {}) },
    httpStatus: httpStatusOf(code),
  };
}

/** `-32002` (resource not found) is `-32602` on 2026-07-28 and later (SEP-2164). */
function withProtocolCode(code: number, protocolVersion: string | undefined): number {
  return code === MCP_ERROR_CODES.RESOURCE_NOT_FOUND && isModernProtocol(protocolVersion)
    ? MCP_ERROR_CODES.INVALID_PARAMS
    : code;
}

/** HTTP 400 for a missing client capability (2026-07-28 MUST), 200 for every other JSON-RPC error. */
function httpStatusOf(code: number): number {
  return code === MCP_ERROR_CODES.MISSING_REQUIRED_CLIENT_CAPABILITY ? 400 : 200;
}

/**
 * The answer a client receives for an error raised while serving `context.method`.
 *
 * @param error What the flow threw: an error, or a `FlowControl` of `this.fail(error)`.
 */
export function toMcpAnswer(error: unknown, context: McpAnswerContext): McpAnswer {
  const failure = failureOf(error);
  if (isInputRequired(failure)) return { outcome: 'signal', signal: failure };
  if (isBuiltProtocolError(failure)) return protocolAnswerOf(failure, context);

  const isDevelopment = context.isDevelopment ?? !isProduction();
  const answering = answeringErrorOf(failure, context);
  logOnce(answering, context, isDevelopment);

  const outcome = answering.outcome ?? 'result';
  if (context.method === 'tools/call' && outcome === 'result') {
    // A class with its own `toMcpError()` (another copy's, or a class that shapes its result) builds the result
    const own = (answering as { toMcpError?: (isDevelopment: boolean) => ToolErrorResult }).toMcpError;
    const result =
      typeof own === 'function' ? own.call(answering, isDevelopment) : errorResultOf(answering, isDevelopment);
    return { outcome: 'result', error: answering, result: result as CallToolResult & ToolErrorResult };
  }

  const code = withProtocolCode(jsonRpcCodeOf(answering), context.protocolVersion);
  return {
    outcome: 'protocol',
    error: answering,
    jsonRpc: { code, message: answerMessageOf(answering, isDevelopment), data: answerDataOf(answering, isDevelopment) },
    httpStatus: httpStatusOf(code),
  };
}
