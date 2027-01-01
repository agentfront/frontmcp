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

import type { CallToolResult, InputRequests, UploadTarget } from '@frontmcp/protocol';
import {
  escapeControlCharacters,
  isFrameworkProtocolError,
  isFrontMcpError,
  isProduction,
  randomUUID,
} from '@frontmcp/utils';

import { FlowControl } from '../common/interfaces/flow.interface';
import { errorMessageForLog, errorStackForLog, requestTextForLog } from '../logger/request-text';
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
  type UrlElicitation,
} from './mcp.error';
import { shortenZodMessage } from './validation-issues';

/** JSON-RPC `-32042` (URLElicitationRequiredError): defined by protocol 2025-11-25, retired in 2026-07-28. */
export const URL_ELICITATION_REQUIRED = -32042;

/**
 * Requests that MAY return an `InputRequiredResult`.
 *
 * The spec enumerates these three and adds "Servers MUST NOT send
 * `InputRequiredResult` responses on any other client requests."
 */
export const MRTR_CAPABLE_METHODS = ['tools/call', 'prompts/get', 'resources/read'] as const;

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
  /**
   * What the client that sent the request can take. Without it the client is assumed to take nothing optional: an
   * error the user must act on (see `McpError.urlElicitations`) is answered without URL-mode elicitation, as it is
   * in a task's stored outcome.
   */
  client?: AnswerClient;
}

/** What the client can take: the capabilities an error's answer depends on. */
export interface AnswerClient {
  /**
   * The client declared URL-mode elicitation: for its session on a 2025-era revision, in this request's
   * `clientCapabilities` on 2026-07-28 (the same check `this.elicit({ mode: 'url' })` makes).
   */
  urlElicitation: boolean;
  /** On 2026-07-28, this request's input round trip (the MRTR exchange), which asks the client for input. */
  inputExchange?: UrlInputExchange;
}

/**
 * The part of the 2026-07-28 MRTR exchange an answer uses: it returns the client's answer to the input request named
 * `inputKey` when the retry carries one, else records the request and throws `InputRequiredSignal`.
 */
export interface UrlInputExchange {
  resolveElicitation(
    pending: {
      message: string;
      requestedSchema: Record<string, unknown>;
      mode: 'url';
      url: string;
      elicitationId: string;
    },
    inputKey: string,
  ): unknown;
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
  /** To await before the answer is built from the signal. */
  settle?(): Promise<void>;
}

/** A request to upload a call's files first (the files extension, protocol 2026-07-28), answered by the dispatcher. */
export interface UploadRequiredLike extends Error {
  readonly code: 'UPLOAD_REQUIRED';
  readonly uploads: UploadTarget[];
  readonly requestState: string;
  /** To await before the answer is built from the signal. */
  settle?(): Promise<void>;
}

/** An answer the 2026-07-28 dispatcher turns into an interim result: `input_required` or `upload_required`. */
export type InterimSignal = InputRequiredLike | UploadRequiredLike;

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

/** A request to upload files first (`UploadRequiredSignal`), from this copy of the SDK or another. */
export function isUploadRequired(error: unknown): error is UploadRequiredLike {
  return (
    isFrontMcpError(error) &&
    error.code === 'UPLOAD_REQUIRED' &&
    Array.isArray((error as Partial<UploadRequiredLike>).uploads) &&
    typeof (error as Partial<UploadRequiredLike>).requestState === 'string'
  );
}

/** An `input_required` or `upload_required` signal: control flow the dispatcher answers, not a failure. */
export function isInterimSignal(error: unknown): error is InterimSignal {
  return isInputRequired(error) || isUploadRequired(error);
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
  shortenZodMessage(error);
  return wrap(error instanceof Error ? error : undefined);
}

/** A JSON-RPC error FrontMCP built: the transport's or dispatcher's own, or a stored task outcome replayed by `tasks/result`. */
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
      /** The HTTP status where the transport answers at HTTP level: see `httpStatusOf`. */
      httpStatus: number;
    }
  | { outcome: 'signal'; signal: InterimSignal };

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
    ...Object.fromEntries(
      Object.entries(context.logContext ?? {}).map(([key, value]) => [key, requestTextForLog(value)]),
    ),
    method: requestTextForLog(context.method),
    errorId: error.errorId,
    code: error.code,
    ...(isDevelopment && error.stack ? { stack: errorStackForLog(error) } : {}),
  };
  // An error's message can carry a caller's or a remote server's text: it stays on one line of the log
  const line = escapeControlCharacters(errorMessageForLog(internalMessage));
  if (error.isPublic) logger.warn(`Public error: ${line}`, meta);
  else logger.error(`Internal error: ${line}`, meta);
}

/** Whether a protocol revision answers a missing resource with `-32602` (2026-07-28 and later). */
function isModernProtocol(protocolVersion: string | undefined): boolean {
  return protocolVersion !== undefined && protocolVersion >= FIRST_MODERN_PROTOCOL_VERSION;
}

/**
 * A JSON-RPC error FrontMCP itself built, answered with its own code and data: one the transport, the dispatcher or the
 * compat layer raised, or a task's stored outcome replayed by `tasks/result`. A protocol error anything else throws (a
 * hook, a plugin, a dependency) carries no mark, and is answered like a plain `Error`: masked in production.
 */
function isBuiltProtocolError(error: unknown): error is BuiltProtocolError {
  if (!(error instanceof Error) || isFrontMcpError(error) || !isFrameworkProtocolError(error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' && Number.isSafeInteger(code);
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

/** HTTP 400 for a missing client capability and for headers that disagree with the body (2026-07-28), else 200. */
function httpStatusOf(code: number): number {
  const { MISSING_REQUIRED_CLIENT_CAPABILITY, HEADER_MISMATCH } = MCP_ERROR_CODES;
  return code === MISSING_REQUIRED_CLIENT_CAPABILITY || code === HEADER_MISMATCH ? 400 : 200;
}

/**
 * The answer a client receives for an error raised while serving `context.method`.
 *
 * @param error What the flow threw: an error, or a `FlowControl` of `this.fail(error)`.
 */
export function toMcpAnswer(error: unknown, context: McpAnswerContext): McpAnswer {
  const failure = failureOf(error);
  if (isInterimSignal(failure)) return { outcome: 'signal', signal: failure };
  if (isBuiltProtocolError(failure)) return protocolAnswerOf(failure, context);

  const isDevelopment = context.isDevelopment ?? !isProduction();
  const answering = answeringErrorOf(failure, context);
  logOnce(answering, context, isDevelopment);

  const asked = urlElicitationAnswerOf(answering, context, isDevelopment);
  if (asked) return asked;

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

/**
 * The spec-native answer to an error the user must act on (`urlElicitations()`, e.g. connect a provider), when the
 * client declared URL-mode elicitation: on 2026-07-28 an `input_required` result asking it to open each page, and
 * before that a `-32042` URLElicitationRequiredError listing them. `undefined` otherwise, so the error answers as its
 * class says (an `isError` result in `tools/call`): when the client did not declare URL mode, when the error names no
 * page, on a 2026-07-28 method that can't answer `input_required` (any but `MRTR_CAPABLE_METHODS`), and on a
 * 2026-07-28 retry that already carries the client's answer to a page (declined, or accepted while the credential is
 * still missing), so the model is told what to ask the user instead of the client being asked again.
 */
function urlElicitationAnswerOf(
  error: AnswerableError,
  context: McpAnswerContext,
  isDevelopment: boolean,
): McpAnswer | undefined {
  const pages: UrlElicitation[] = typeof error.urlElicitations === 'function' ? error.urlElicitations() : [];
  if (pages.length === 0 || context.client?.urlElicitation !== true) return undefined;

  const exchange = context.client.inputExchange;
  if (exchange) {
    if (!(MRTR_CAPABLE_METHODS as readonly string[]).includes(context.method)) return undefined;
    let signal: InputRequiredLike | undefined;
    for (const page of pages) {
      try {
        exchange.resolveElicitation(
          {
            message: page.message,
            requestedSchema: { type: 'object', properties: {} },
            mode: 'url',
            url: page.url,
            elicitationId: elicitationIdOf(),
          },
          page.key,
        );
        // The retry carries the client's answer to this page, and the user still has to act
        return undefined;
      } catch (raised) {
        // The exchange records every page it is asked for, so the last signal asks for all of them
        if (!isInputRequired(raised)) throw raised;
        signal = raised;
      }
    }
    return signal ? { outcome: 'signal', signal } : undefined;
  }

  // -32042 was retired in 2026-07-28: a request of that revision without an exchange answers as the class says
  if (isModernProtocol(context.protocolVersion)) return undefined;
  const shown = typeof error.urlElicitationError === 'function' ? error.urlElicitationError() : error;
  const data = answerDataOf(shown, isDevelopment);
  return {
    outcome: 'protocol',
    error,
    jsonRpc: {
      code: URL_ELICITATION_REQUIRED,
      message: answerMessageOf(shown, isDevelopment),
      data: {
        ...data,
        elicitations: pages.map((page) => ({
          mode: 'url',
          elicitationId: elicitationIdOf(),
          url: page.url,
          message: page.message,
        })),
      },
    },
    httpStatus: 200,
  };
}

function elicitationIdOf(): string {
  return `elicit-${randomUUID()}`;
}
