// errors/mcp.error.ts
import { AuthorityDeniedError } from '@frontmcp/auth';
import { AuthInternalError } from '@frontmcp/auth/schemas';
import { GuardError, GuardStorageUnavailableError } from '@frontmcp/guard';
import { brandClass, bytesToHex, isBrandedInstance, isProduction, randomBytes } from '@frontmcp/utils';

/**
 * MCP-specific error codes per JSON-RPC specification.
 * These codes are used in the JSON-RPC error response format.
 */
export const MCP_ERROR_CODES = {
  /** Unauthorized - missing credentials (-32001) */
  UNAUTHORIZED: -32001,
  /** Resource not found (-32002) */
  RESOURCE_NOT_FOUND: -32002,
  /** Forbidden - invalid or insufficient credentials (-32003) */
  FORBIDDEN: -32003,
  /** Invalid request (-32600) */
  INVALID_REQUEST: -32600,
  /** Method not found (-32601) */
  METHOD_NOT_FOUND: -32601,
  /** Invalid params (-32602) */
  INVALID_PARAMS: -32602,
  /** Internal error (-32603) */
  INTERNAL_ERROR: -32603,
  /** Parse error (-32700) */
  PARSE_ERROR: -32700,
} as const;

export type McpErrorCode = (typeof MCP_ERROR_CODES)[keyof typeof MCP_ERROR_CODES];

/**
 * How the caller can get past a refusal: what to do and, when a tool does it, that tool and its arguments.
 * Sent as JSON-RPC `data.remedy`, and in a tool-call error result as a `To fix:` line and `_meta.remedy`.
 */
export interface ErrorRemedy {
  say: string;
  tool?: string;
  args?: Record<string, unknown>;
}

/** Error ids issued where random values can't be generated (see `McpError.generateErrorId`). */
let sequentialErrorIds = 0;

/**
 * Base class for all MCP-related errors
 */
export abstract class McpError extends Error {
  /**
   * `instanceof McpError` (and `PublicMcpError`, `InternalMcpError`) also recognises an error made by
   * another copy of the SDK in the process, such as the CommonJS copy `@frontmcp/observability` loads
   * in an ES-module project (#802). Other subclasses keep the plain check.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  /**
   * Unique error ID for tracking in logs
   */
  errorId: string;

  /**
   * Whether this error should expose details to the client
   */
  abstract readonly isPublic: boolean;

  /**
   * HTTP status code equivalent (for reference)
   */
  abstract readonly statusCode: number;

  /**
   * Error code for categorization
   */
  abstract readonly code: string;

  protected constructor(message: string, errorId?: string) {
    super(message);
    this.name = this.constructor.name;
    this.errorId = errorId || this.generateErrorId();
    Error.captureStackTrace(this, this.constructor);
  }

  private generateErrorId(): string {
    try {
      return `err_${bytesToHex(randomBytes(8))}`;
    } catch {
      // An edge isolate refuses random values while its module evaluates, where a startup check can
      // already throw; the error must still be the one thrown, so its id is a sequence number there.
      sequentialErrorIds += 1;
      return `err_${sequentialErrorIds.toString(16).padStart(16, '0')}`;
    }
  }

  /**
   * Get the public-facing error message
   */
  abstract getPublicMessage(): string;

  /**
   * Get the internal error message (for logging)
   */
  getInternalMessage(): string {
    return this.message;
  }

  /**
   * Convert to MCP error response format: the text a client reads, the same in development and production for a
   * public error. Development adds an internal error's own message and `_meta.stack`.
   */
  toMcpError(isDevelopment = false): {
    content: Array<{ type: 'text'; text: string }>;
    isError: true;
    _meta?: {
      errorId: string;
      code: string;
      timestamp: string;
      stack?: string;
      remedy?: ErrorRemedy;
      retryable?: boolean;
    };
  } {
    // The text a resource's or prompt's JSON-RPC error carries too: a public error's public message, and an
    // internal one's own message only in development. The stack is `_meta.stack`, and the log has the rest.
    const message = isDevelopment && !this.isPublic ? this.message : this.getPublicMessage();

    return {
      content: [
        {
          type: 'text',
          text: message,
        },
      ],
      isError: true,
      _meta: {
        errorId: this.errorId,
        code: this.code,
        timestamp: new Date().toISOString(),
        ...(isDevelopment && { stack: this.stack }),
      },
    };
  }
}

brandClass(McpError, '@frontmcp/sdk:McpError');

/**
 * Public errors - safe to expose to clients
 * These include validation errors, not found errors, etc.
 */
export class PublicMcpError extends McpError {
  readonly isPublic = true;
  readonly statusCode: number;
  readonly code: string;

  /**
   * Optional RFC 6750 `WWW-Authenticate` challenge to forward to the client
   * when the error maps to a 401. Set by callers that attach an auth challenge
   * (e.g. the local transport adapter when a verified token's session can't be
   * reconstructed, #471); rendered by the flow runner into a response header.
   */
  readonly wwwAuthenticate?: string;

  readonly remedy?: ErrorRemedy;

  constructor(
    message: string,
    code = 'PUBLIC_ERROR',
    statusCode = 400,
    wwwAuthenticate?: string,
    remedy?: ErrorRemedy,
  ) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.wwwAuthenticate = wwwAuthenticate;
    this.remedy = remedy;
  }

  getPublicMessage(): string {
    return this.message;
  }

  override toMcpError(isDevelopment = false): ReturnType<McpError['toMcpError']> {
    const response = super.toMcpError(isDevelopment);
    if (!this.remedy || !response._meta) return response;
    const remedyLine = describeRemedy(this.remedy);
    return {
      ...response,
      content: response.content.map((item) => ({ ...item, text: `${item.text}\n${remedyLine}` })),
      _meta: { ...response._meta, remedy: this.remedy },
    };
  }
}

brandClass(PublicMcpError, '@frontmcp/sdk:PublicMcpError');

function describeRemedy({ say, tool, args }: ErrorRemedy): string {
  if (!tool) return `To fix: ${say}`;
  return `To fix: ${say} (call ${tool}${args ? ` with ${JSON.stringify(args)}` : ''})`;
}

export interface RefusalOptions {
  /** Defaults to `'REFUSED'`. */
  code?: string;
  /** Defaults to 403. */
  status?: number;
  remedy?: ErrorRemedy;
}

/**
 * A public refusal with the remedy that gets past it, for `this.fail(...)`:
 * `this.fail(refused('Reviews are off', { remedy: { say: 'Turn on Reviews in Settings', tool: 'settings_set' } }))`.
 */
export function refused(message: string, options: RefusalOptions = {}): PublicMcpError {
  return new PublicMcpError(message, options.code ?? 'REFUSED', options.status ?? 403, undefined, options.remedy);
}

/**
 * Internal errors - should not expose details to clients
 * These are server errors, unexpected failures, etc.
 */
export class InternalMcpError extends McpError {
  readonly isPublic = false;
  readonly statusCode = 500;
  readonly code: string;

  constructor(message: string, code = 'INTERNAL_ERROR') {
    super(message);
    this.code = code;
  }

  getPublicMessage(): string {
    return `Internal FrontMCP error. Please contact support with error ID: ${this.errorId}`;
  }
}

brandClass(InternalMcpError, '@frontmcp/sdk:InternalMcpError');

// ============================================================================
// Specific Error Classes
// ============================================================================

/**
 * Tool not found error
 */
export class ToolNotFoundError extends PublicMcpError {
  constructor(toolName: string) {
    super(`Tool "${toolName}" not found`, 'TOOL_NOT_FOUND', 404);
  }
}

/**
 * Tool not consented error.
 *
 * Thrown at `tools/call` time when consent mode is enabled and the caller's
 * verified token carries a `consent` claim whose selected-tool set does NOT
 * include the requested tool. This is the runtime enforcement of the consent
 * screen: a user who unchecked a tool during authorization cannot invoke it.
 *
 * Tokens with NO consent metadata (consent disabled) never reach this error —
 * the call-tool flow skips the check entirely so the default (allow-all)
 * behavior is preserved.
 *
 * Thrown inside `tools/call`, which answers it, like every tool error, with an
 * `isError: true` result whose `_meta.code` is `'TOOL_NOT_CONSENTED'`, so
 * clients can tell a deliberately-withheld tool from a missing one.
 * `toJsonRpcError()` gives its JSON-RPC form, -32003 (FORBIDDEN), for code
 * that answers it as a JSON-RPC error itself.
 */
export class ToolNotConsentedError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;
  readonly toolName: string;

  constructor(toolName: string) {
    super(
      `Tool "${toolName}" was not consented for this session. Re-authorize and select it to enable access.`,
      'TOOL_NOT_CONSENTED',
      403,
    );
    this.toolName = toolName;
  }

  toJsonRpcError(): {
    code: number;
    message: string;
    data: { tool: string };
  } {
    return {
      code: this.mcpErrorCode,
      message: this.getPublicMessage(),
      data: { tool: this.toolName },
    };
  }
}

/**
 * Entry unavailable in the current environment.
 * Thrown when a tool/resource/prompt/skill/agent exists but is restricted
 * by its `availableWhen` constraint (os, runtime, deployment, provider,
 * target, surface, or env).
 *
 * Issue #417 — the error data now carries `missingAxes` so clients can
 * surface "this tool isn't reachable because surface=mcp / provider=vercel
 * / target=cli / …" without parsing the prose message.
 *
 * `tools/call` answers it, like every tool error, with an `isError: true`
 * result whose `_meta.code` is `'ENTRY_UNAVAILABLE'`; a request that answers
 * errors as JSON-RPC errors (`resources/read`, `prompts/get`) gets -32003
 * (FORBIDDEN) with this data.
 *
 * In production (`NODE_ENV=production`) a client reads the entry and the axes
 * that did not match, with the remedy, and nothing about the machine: the
 * runtime context (OS, runtime, deployment, provider, target) and the entry's
 * full constraint, whose matched axes would name the host, are left out of
 * the message and `data`. `message` itself, which the server logs, keeps them.
 */
export class EntryUnavailableError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;
  readonly entryType: string;
  readonly entryName: string;
  readonly availability?: unknown;
  readonly runtimeContext?: unknown;
  /** Issue #417 — axes that failed to match (e.g. ['surface', 'provider']). */
  readonly missingAxes: string[];
  /** The message without the constraint and the runtime context, for a client in production. */
  private readonly productionMessage: string;

  constructor(
    entryType: string,
    entryName: string,
    availability?: unknown,
    runtimeContext?: unknown,
    missingAxes: string[] = [],
  ) {
    const safeStringify = (v: unknown): string => {
      try {
        return JSON.stringify(v);
      } catch {
        return String(v);
      }
    };
    const constraint = availability ? ` (requires: ${safeStringify(availability)})` : '';
    const current = runtimeContext ? ` (current: ${safeStringify(runtimeContext)})` : '';
    const axesNote = missingAxes.length > 0 ? ` (missing axes: ${missingAxes.join(', ')})` : '';
    const unavailable = `${entryType} "${entryName}" is not available in the current environment`;
    super(
      `${unavailable}${constraint}${current}${axesNote}`,
      'ENTRY_UNAVAILABLE',
      403,
      undefined,
      availabilityRemedy(entryType, availability, missingAxes),
    );
    this.entryType = entryType;
    this.entryName = entryName;
    this.availability = availability;
    this.runtimeContext = runtimeContext;
    this.missingAxes = missingAxes;
    this.productionMessage = `${unavailable}${axesNote}`;
  }

  /** The full message outside production; in production, the entry and the axes that did not match only. */
  override getPublicMessage(): string {
    return isProduction() ? this.productionMessage : this.message;
  }

  /**
   * Convert to JSON-RPC error format per MCP specification.
   *
   * Issue #417 — `data` now exposes `{tool, missingAxes, constraint, context}`
   * so MCP clients can react structurally without parsing prose. In production
   * `constraint` and `context` are left out: they describe the server's host.
   */
  toJsonRpcError(): {
    code: number;
    message: string;
    data: {
      entryType: string;
      entry: string;
      missingAxes: string[];
      constraint?: unknown;
      context?: unknown;
    };
  } {
    const hostDetails = !isProduction();
    return {
      code: this.mcpErrorCode,
      message: this.getPublicMessage(),
      data: {
        entryType: this.entryType,
        entry: this.entryName,
        missingAxes: this.missingAxes,
        ...(hostDetails && this.availability ? { constraint: this.availability } : {}),
        ...(hostDetails && this.runtimeContext ? { context: this.runtimeContext } : {}),
      },
    };
  }

  /** A tool's error result carries the axes too, in `_meta`, as `data` does for a resource or prompt. */
  override toMcpError(isDevelopment = false): ReturnType<PublicMcpError['toMcpError']> & {
    _meta?: { missingAxes: string[]; constraint?: unknown; context?: unknown };
  } {
    const response = super.toMcpError(isDevelopment);
    if (!response._meta) return response as ReturnType<EntryUnavailableError['toMcpError']>;
    const { missingAxes, constraint, context } = this.toJsonRpcError().data;
    return {
      ...response,
      _meta: {
        ...response._meta,
        missingAxes,
        ...(constraint ? { constraint } : {}),
        ...(context ? { context } : {}),
      },
    };
  }
}

/**
 * A tool, resource, resource template or prompt whose `enabled` is off: answered to `tools/call`, `resources/read`
 * and `prompts/get`, with the remedy of its `EnabledSource` (or one naming the entry).
 */
export class FeatureOffError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;

  constructor(
    readonly entryType: string,
    readonly entryName: string,
    remedy?: ErrorRemedy,
  ) {
    super(
      `${entryType} "${entryName}" is turned off`,
      'FEATURE_OFF',
      403,
      undefined,
      remedy ?? { say: `Ask the server's operator to turn on ${entryType.toLowerCase()} "${entryName}".` },
    );
  }

  toJsonRpcError() {
    return {
      code: this.mcpErrorCode,
      message: this.getPublicMessage(),
      data: { code: this.code, status: this.statusCode, entryType: this.entryType, entry: this.entryName },
    };
  }
}

/**
 * A call to a tool that is not in the session's current tool list, from a session that last listed an older one.
 * The session is sent `notifications/tools/list_changed` along with it.
 */
export class StaleToolListError extends PublicMcpError {
  constructor(readonly toolName: string) {
    super(
      `Tool "${toolName}" is not in the current tool list; this session's tool list is out of date`,
      'STALE_TOOL_LIST',
      409,
      undefined,
      { say: 'Call tools/list again, then call a tool from the new list.' },
    );
  }

  toJsonRpcError() {
    return {
      code: MCP_ERROR_CODES.INVALID_PARAMS,
      message: this.getPublicMessage(),
      data: { code: this.code, status: this.statusCode, tool: this.toolName },
    };
  }
}

/** A `fileSignal()` called with a path, key or option it cannot use; thrown where the entry is declared. */
export class InvalidFileSignalError extends InternalMcpError {
  constructor(details: string) {
    super(`fileSignal(): ${details}`, 'INVALID_FILE_SIGNAL');
  }
}

/** A `resourceStore()` or key declared with options it cannot use, or a materialized resource without a `from` key. */
export class InvalidResourceStoreError extends InternalMcpError {
  constructor(details: string) {
    super(`resourceStore(): ${details}`, 'INVALID_RESOURCE_STORE');
  }
}

/** A producer run on a resource store that closed before the run could store its output; the next read runs it again. */
export class ResourceStoreClosedError extends InternalMcpError {
  constructor(key?: string) {
    const subject = key === undefined ? 'a key' : `key "${key}"`;
    super(`resourceStore(): the store closed while ${subject} was being produced`, 'RESOURCE_STORE_CLOSED');
  }
}

/** The environment that offers an entry: each missing axis set to a value its `availableWhen` allows, if any does. */
function availabilityRemedy(entryType: string, availability: unknown, missingAxes: string[]): ErrorRemedy | undefined {
  const requirements = missingAxes.map((axis) => {
    const allowed = (availability as Record<string, unknown> | undefined)?.[axis];
    return Array.isArray(allowed) && allowed.length > 0 ? `${axis} is ${allowed.join(' or ')}` : undefined;
  });
  if (requirements.length === 0 || requirements.includes(undefined)) return undefined;
  return { say: `Run the server where ${requirements.join(' and ')} to use this ${entryType.toLowerCase()}.` };
}

/**
 * Resource not found error
 */
export class ResourceNotFoundError extends PublicMcpError {
  readonly uri: string;
  readonly mcpErrorCode = MCP_ERROR_CODES.RESOURCE_NOT_FOUND;

  constructor(uri: string) {
    super(`Resource not found: ${uri}`, 'RESOURCE_NOT_FOUND', 404);
    this.uri = uri;
  }

  /**
   * Convert to JSON-RPC error format per MCP specification.
   *
   * @example
   * {
   *   "code": -32002,
   *   "message": "Resource not found: file:///missing.txt",
   *   "data": { "uri": "file:///missing.txt" }
   * }
   */
  toJsonRpcError(): {
    code: number;
    message: string;
    data?: { uri: string };
  } {
    return {
      code: this.mcpErrorCode,
      message: this.getPublicMessage(),
      data: { uri: this.uri },
    };
  }
}

/**
 * Resource read error (internal)
 */
export class ResourceReadError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(uri: string, originalError?: Error) {
    super(`Resource "${uri}" read failed: ${originalError?.message || 'Unknown error'}`, 'RESOURCE_READ_ERROR');
    this.originalError = originalError;
  }

  override getInternalMessage(): string {
    if (this.originalError?.stack) {
      return `${this.message}\n\nOriginal error:\n${this.originalError.stack}`;
    }
    return this.message;
  }
}

/**
 * Invalid resource URI error
 *
 * @deprecated Nothing in FrontMCP throws it: throw `InvalidInputError` or `ResourceNotFoundError` instead. Removed in the next major.
 */
export class InvalidResourceUriError extends PublicMcpError {
  constructor(uri: string, reason?: string) {
    super(`Invalid resource URI: ${uri}${reason ? ` (${reason})` : ''}`, 'INVALID_RESOURCE_URI', 400);
  }
}

/** The most validation issues an InvalidInputError keeps and reports, nested union issues included. */
export const MAX_REPORTED_VALIDATION_ISSUES = 20;

/** The most characters of validation details an InvalidInputError message carries. */
export const MAX_VALIDATION_DETAILS_CHARS = 16 * 1024;

/** The nested issue lists of a union issue, or undefined for any other issue. */
function nestedIssueLists(issue: unknown): unknown[][] | undefined {
  const nested = (issue as { errors?: unknown } | null)?.errors;
  return Array.isArray(nested) && nested.every(Array.isArray) ? (nested as unknown[][]) : undefined;
}

/** The issues an InvalidInputError leaves out, and the nested issue lists it has kept or counted so far. */
interface IssueBudget {
  left: number;
  omitted: number;
  readonly lists: Set<unknown>;
}

/**
 * How many issues an issue stands for: itself and every issue nested in it. A list of nested issues that several issues
 * share counts once, with the first of them.
 */
function countIssues(issue: unknown, lists: Set<unknown>): number {
  let count = 0;
  const pending: unknown[] = [issue];
  while (pending.length > 0) {
    count += 1;
    const nested = nestedIssueLists(pending.pop());
    if (!nested || lists.has(nested)) continue;
    lists.add(nested);
    for (const branch of nested) for (const nestedIssue of branch) pending.push(nestedIssue);
  }
  return count;
}

/** The first `budget.left` issues of a list, with the nested lists of union issues cut to the same budget. */
function keepIssues(issues: readonly unknown[], budget: IssueBudget, isCounted = false): unknown[] {
  const kept: unknown[] = [];
  for (const issue of issues) {
    if (budget.left <= 0) {
      if (!isCounted) budget.omitted += countIssues(issue, budget.lists);
      continue;
    }
    budget.left -= 1;
    const nested = nestedIssueLists(issue);
    if (nested) {
      const isShared = budget.lists.has(nested);
      budget.lists.add(nested);
      kept.push({ ...(issue as object), errors: nested.map((branch) => keepIssues(branch, budget, isShared)) });
    } else {
      kept.push(issue);
    }
  }
  return kept;
}

/**
 * Invalid input validation error.
 *
 * A list of issues is kept to its first {@link MAX_REPORTED_VALIDATION_ISSUES}; `omittedValidationErrors` counts
 * the rest, a list of nested issues that several issues share once, and the message names how many were left out.
 */
export class InvalidInputError extends PublicMcpError {
  readonly validationErrors?: any;
  /** How many issues past {@link MAX_REPORTED_VALIDATION_ISSUES} were left out of `validationErrors`. */
  readonly omittedValidationErrors: number = 0;

  constructor(message = 'Invalid input: validation failed', validationErrors?: any) {
    super(message, 'INVALID_INPUT', 400);
    if (Array.isArray(validationErrors)) {
      const budget = { left: MAX_REPORTED_VALIDATION_ISSUES, omitted: 0, lists: new Set() };
      this.validationErrors = keepIssues(validationErrors, budget);
      this.omittedValidationErrors = budget.omitted;
    } else {
      this.validationErrors = validationErrors;
    }
  }

  private detailsText(): string {
    if (!this.validationErrors) return '';
    let details = JSON.stringify(this.validationErrors, null, 2) ?? '';
    if (details.length > MAX_VALIDATION_DETAILS_CHARS) details = `${details.slice(0, MAX_VALIDATION_DETAILS_CHARS)}…`;
    const omitted = this.omittedValidationErrors
      ? `\n(${this.omittedValidationErrors} more issue${this.omittedValidationErrors === 1 ? '' : 's'} not shown)`
      : '';
    return `\nDetails: ${details}${omitted}`;
  }

  override getInternalMessage(): string {
    return this.message + this.detailsText();
  }
  override getPublicMessage(): string {
    return this.message + this.detailsText();
  }
}

/**
 * Invalid output validation error (internal - don't expose schema details)
 */
export interface InvalidOutputErrorDetails {
  /** Property path inside the structured output where the violation was found. */
  path?: string;
  /** String form of the offending value (e.g., 'Infinity', 'NaN'). */
  value?: string;
  /** Free-form reason for the rejection (e.g., 'non-finite-number'). */
  reason?: string;
  /** What returned the output, named in the message. Defaults to 'Tool'. */
  entry?: 'Tool' | 'Prompt' | 'Resource';
}

export class InvalidOutputError extends InternalMcpError {
  private readonly hasCustomErrorId: boolean;
  /** Optional structured context — path/value/reason — for diagnostics. */
  readonly details?: InvalidOutputErrorDetails;

  constructor(errorIdOrDetails?: string | InvalidOutputErrorDetails, maybeDetails?: InvalidOutputErrorDetails) {
    // Support both the legacy `new InvalidOutputError(errorId?)` call shape
    // and the new `new InvalidOutputError(details?)` / `(errorId, details)` shapes.
    const errorId = typeof errorIdOrDetails === 'string' ? errorIdOrDetails : undefined;
    const details: InvalidOutputErrorDetails | undefined =
      typeof errorIdOrDetails === 'object' && errorIdOrDetails !== null ? errorIdOrDetails : maybeDetails;

    const baseMsg = `${details?.entry ?? 'Tool'} output validation failed`;
    const detailFragment = details?.reason
      ? ` (${details.reason}${details.path ? ` at ${details.path}` : ''}${details.value !== undefined ? `: ${details.value}` : ''})`
      : '';
    super(baseMsg + detailFragment, 'INVALID_OUTPUT');
    this.hasCustomErrorId = !!errorId;
    if (errorId) {
      this.errorId = errorId;
    }
    this.details = details;
  }

  override getPublicMessage(): string {
    // The public message intentionally omits the path/value (those can leak
    // implementation details). The internal `.message` and the `.details`
    // property carry the diagnostic info for logs.
    if (this.hasCustomErrorId) {
      return `Output validation failed. Please contact support with error ID: ${this.errorId}`;
    }
    return 'Output validation failed. Please contact support.';
  }
}

/** The InvalidOutputError for an entry's output that failed to parse, naming the first issue's path and reason. */
export function invalidOutputFromParseFailure(
  entry: InvalidOutputErrorDetails['entry'],
  error: Error,
): InvalidOutputError {
  const issues = (error as { issues?: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }> }).issues;
  const firstIssue = issues?.[0];
  return new InvalidOutputError({
    entry,
    reason: firstIssue?.message ?? error.message,
    path: firstIssue?.path?.length ? firstIssue.path.map(String).join('.') : undefined,
  });
}

/**
 * Invalid method error
 */
export class InvalidMethodError extends PublicMcpError {
  constructor(method: string, expected: string) {
    super(`Invalid method "${method}". Expected "${expected}"`, 'INVALID_METHOD', 400);
  }
}

/**
 * Request body exceeded the configured size limit.
 * Mapped to HTTP 413 by transport adapters and to JSON-RPC -32600
 * (Invalid Request) by `toJsonRpcError()` — JSON-RPC has no dedicated
 * "payload too large" code.
 */
export class PayloadTooLargeError extends PublicMcpError {
  readonly limit?: number;
  readonly length?: number;
  readonly mcpErrorCode = MCP_ERROR_CODES.INVALID_REQUEST;

  constructor(limit?: number, length?: number) {
    super('Payload Too Large', 'PAYLOAD_TOO_LARGE', 413);
    this.limit = limit;
    this.length = length;
  }

  toJsonRpcError(): {
    code: number;
    message: string;
    data: { limit?: number; length?: number };
  } {
    return {
      code: this.mcpErrorCode,
      message: this.getPublicMessage(),
      data: { limit: this.limit, length: this.length },
    };
  }
}

/**
 * Tool execution error (internal)
 */
export class ToolExecutionError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(toolName: string, originalError?: Error) {
    super(`Tool "${toolName}" execution failed: ${originalError?.message || 'Unknown error'}`, 'TOOL_EXECUTION_ERROR');
    this.originalError = originalError;
  }

  override getInternalMessage(): string {
    if (this.originalError?.stack) {
      return `${this.message}\n\nOriginal error:\n${this.originalError.stack}`;
    }
    return this.message;
  }
}

/**
 * Rate limit error
 */
export class RateLimitError extends PublicMcpError {
  constructor(retryAfter?: number) {
    const message = retryAfter ? `Rate limit exceeded. Retry after ${retryAfter} seconds` : 'Rate limit exceeded';
    super(message, 'RATE_LIMIT_EXCEEDED', 429);
  }
}

/**
 * Quota exceeded error
 */
export class QuotaExceededError extends PublicMcpError {
  constructor(quotaType = 'usage') {
    super(`${quotaType} quota exceeded`, 'QUOTA_EXCEEDED', 429);
  }
}

/**
 * An anonymous caller asked for a tool or prompt that `publicAccess` does not list: the entry exists, signed-in
 * callers may use it. `tools/call` answers it with an `isError: true` result whose `_meta.code` is
 * `'PUBLIC_ACCESS_DENIED'`; `prompts/get` and `completion/complete` answer JSON-RPC -32003 (FORBIDDEN).
 */
export class PublicAccessDeniedError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;

  constructor(kind: 'tool' | 'prompt', name: string) {
    super(`The ${kind} "${name}" is not available to anonymous callers`, 'PUBLIC_ACCESS_DENIED', 403);
  }

  toJsonRpcError(): { code: number; message: string } {
    return { code: this.mcpErrorCode, message: this.getPublicMessage() };
  }
}

/**
 * Unauthorized error
 */
export class UnauthorizedError extends PublicMcpError {
  constructor(message = 'Unauthorized', wwwAuthenticate?: string) {
    super(message, 'UNAUTHORIZED', 401, wwwAuthenticate);
  }
}

/**
 * Generic server error wrapper
 */
export class GenericServerError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(message: string, originalError?: Error) {
    super(message, 'SERVER_ERROR');
    this.originalError = originalError;
  }

  override getInternalMessage(): string {
    if (this.originalError?.stack) {
      return `${this.message}\n\nOriginal error:\n${this.originalError.stack}`;
    }
    return this.message;
  }
}

/**
 * Dependency not found error (internal) - thrown when a required dependency
 * is not found in a registry during initialization.
 */
export class DependencyNotFoundError extends InternalMcpError {
  constructor(registryName: string, dependencyName: string) {
    super(`Dependency "${dependencyName}" not found in ${registryName}`, 'DEPENDENCY_NOT_FOUND');
  }
}

/**
 * Invalid hook flow error - thrown when a hook is registered with a flow
 * that is not supported by the entry type (e.g., tool hook on resource class).
 */
export class InvalidHookFlowError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'INVALID_HOOK_FLOW');
  }
}

/**
 * Invalid plugin scope error - thrown when a plugin with scope='server'
 * is used in a standalone app, which is not allowed.
 */
export class InvalidPluginScopeError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'INVALID_PLUGIN_SCOPE');
  }
}

/**
 * Request context not available error - thrown when code attempts to access
 * RequestContext outside of a request scope (i.e., without AsyncLocalStorage context).
 */
export class RequestContextNotAvailableError extends InternalMcpError {
  constructor(
    message = 'RequestContext not available. Ensure execution runs within a request scope created by RequestContextStorage.run().',
  ) {
    super(message, 'REQUEST_CONTEXT_NOT_AVAILABLE');
  }
}

/**
 * Auth configuration error - thrown when auth configuration is invalid
 * (e.g., transparent mode on parent with multiple child providers).
 */
export class AuthConfigurationError extends PublicMcpError {
  readonly errors: string[];
  readonly suggestion?: string;

  constructor(message: string, options?: { errors?: string[]; suggestion?: string }) {
    super(message, 'AUTH_CONFIGURATION_ERROR', 500);
    this.errors = options?.errors ?? [message];
    this.suggestion = options?.suggestion;
  }

  override getPublicMessage(): string {
    let msg = this.message;
    if (this.suggestion) {
      msg += `\n\nTo fix this issue:\n${this.suggestion}`;
    }
    return msg;
  }
}

// ============================================================================
// Prompt Errors
// ============================================================================

/**
 * Prompt not found error.
 */
export class PromptNotFoundError extends PublicMcpError {
  constructor(promptName: string) {
    super(`Prompt not found: ${promptName}`, 'PROMPT_NOT_FOUND', 404);
  }
}

/**
 * Prompt execution error - wraps errors during prompt execution.
 */
export class PromptExecutionError extends InternalMcpError {
  readonly promptName: string;
  readonly originalError?: Error;

  constructor(promptName: string, cause?: Error) {
    super(
      cause ? `Prompt execution failed: ${cause.message}` : `Prompt execution failed: ${promptName}`,
      'PROMPT_EXECUTION_FAILED',
    );
    this.promptName = promptName;
    this.originalError = cause;
  }

  override getInternalMessage(): string {
    if (this.originalError?.stack) {
      return `${this.message}\n\nOriginal error:\n${this.originalError.stack}`;
    }
    return this.message;
  }
}

// ============================================================================
// Session & Client Errors
// ============================================================================

/**
 * Session missing error, for a request made without a valid session.
 * This is a public error as the client needs to know they need to authenticate.
 *
 * @deprecated Nothing in FrontMCP throws it: throw `UnauthorizedError` instead. Removed in the next major.
 */
export class SessionMissingError extends PublicMcpError {
  constructor(message = 'Unauthorized: missing session') {
    super(message, 'SESSION_MISSING', 401);
  }
}

/**
 * Unsupported client version error - thrown when a client connects with
 * an unsupported protocol version.
 */
export class UnsupportedClientVersionError extends PublicMcpError {
  readonly clientVersion: string;

  constructor(version: string) {
    super(`Unsupported client version: ${version}`, 'UNSUPPORTED_CLIENT_VERSION', 400);
    this.clientVersion = version;
  }

  /**
   * Factory method for creating from a version string.
   */
  static fromVersion(version: string): UnsupportedClientVersionError {
    return new UnsupportedClientVersionError(version);
  }
}

// ============================================================================
// Configuration Errors
// ============================================================================

/**
 * Global configuration not found error - thrown when a plugin requires
 * global configuration that is not defined in @FrontMcp decorator.
 */
export class GlobalConfigNotFoundError extends PublicMcpError {
  readonly pluginName: string;
  readonly configKey: string;

  constructor(pluginName: string, configKey: string) {
    super(
      `Plugin "${pluginName}" requires global "${configKey}" configuration. ` +
        `Add "${configKey}" to your @FrontMcp decorator options.`,
      'GLOBAL_CONFIG_NOT_FOUND',
      500,
    );
    this.pluginName = pluginName;
    this.configKey = configKey;
  }
}

// ============================================================================
// Error Utilities
// ============================================================================

/**
 * Check if the error is a public error that can be safely shown to users
 */
export function isPublicError(error: any): error is PublicMcpError {
  return error instanceof McpError && error.isPublic;
}

/**
 * An authorities policy refused the caller. Public, so the caller and the model learn why.
 * `tools/call` answers it with an `isError: true` result whose `_meta.code` is `'AUTHORITY_DENIED'`; a request
 * that answers errors as JSON-RPC errors (`resources/read`, `prompts/get`) gets -32003 (FORBIDDEN).
 */
export class AuthorityDeniedMcpError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;
  private readonly denialData: Record<string, unknown> | undefined;

  constructor(denied: AuthorityDeniedError) {
    super(denied.message, denied.code, denied.statusCode);
    this.denialData = denied.toJsonRpcError().data;
  }

  toJsonRpcError(): { code: number; message: string; data?: Record<string, unknown> } {
    return { code: this.mcpErrorCode, message: this.getPublicMessage(), data: this.denialData };
  }

  /**
   * A refused `tools/call` answers with a result, not a JSON-RPC error: its `_meta` carries the scopes
   * `authorities.scopeMapping` says would grant the call, as a refused read or prompt carries them in `data`.
   */
  override toMcpError(
    isDevelopment = false,
  ): ReturnType<PublicMcpError['toMcpError']> & { _meta?: { requiredScopes?: string[] } } {
    const response = super.toMcpError(isDevelopment);
    const requiredScopes = this.denialData?.['requiredScopes'] as string[] | undefined;
    if (!requiredScopes || !response._meta) return response;
    return { ...response, _meta: { ...response._meta, requiredScopes } };
  }
}

/**
 * A guard limit refused or stopped the call (rate limit, concurrency, queue or execution
 * timeout). Public, so the caller learns which limit it hit, under the guard's own code.
 */
export class GuardLimitMcpError extends PublicMcpError {
  /** The guard's own message — what the server logs. */
  private readonly detail: string;

  constructor(error: GuardError) {
    super(publicGuardMessage(error), error.code, error.statusCode);
    this.detail = error.message;
  }

  override getInternalMessage(): string {
    return this.detail;
  }
}

/**
 * The limit errors describe the caller's own request and are read as they are. A storage
 * outage's message names the store's address and the server's fallback setting, which the
 * client has no use for, so it reads as the 503 it is; the detail stays in the server log.
 */
function publicGuardMessage(error: GuardError): string {
  if (error instanceof GuardStorageUnavailableError) {
    return 'Service temporarily unavailable: the rate-limit store cannot be reached. Retry shortly.';
  }
  return error.message;
}

/**
 * Whether an error thrown inside an entry already says what the client should see
 * (a public error, an authorities refusal, or an `@frontmcp/auth` error with its own code),
 * so a flow passes it on unwrapped.
 */
export function isClientFacingError(error: unknown): boolean {
  return isPublicError(error) || error instanceof AuthorityDeniedError || error instanceof AuthInternalError;
}

/** An `@frontmcp/auth` error keeps its code and error ID; its message reaches the client only when it is public. */
function fromAuthError(error: AuthInternalError): McpError {
  const converted = error.isPublic
    ? new PublicMcpError(error.message, error.code, error.statusCode)
    : new InternalMcpError(error.message, error.code);
  converted.errorId = error.errorId;
  converted.stack = error.stack;
  return converted;
}

const CONVERTED_ERRORS = Symbol.for('@frontmcp/sdk/converted-errors');

/**
 * The MCP error each error was converted to, so its error ID is the same wherever it is reported.
 * Kept on `globalThis`, so another copy of the SDK in the process (#802) reports the same ID too.
 */
function convertedErrors(): WeakMap<object, McpError> {
  const host = globalThis as typeof globalThis & { [CONVERTED_ERRORS]?: WeakMap<object, McpError> };
  host[CONVERTED_ERRORS] ??= new WeakMap<object, McpError>();
  return host[CONVERTED_ERRORS];
}

/**
 * Convert any error to an MCP error. The same error always converts to the same MCP error.
 */
export function toMcpError(error: any): McpError {
  if (error instanceof McpError) {
    return error;
  }

  if (error !== null && typeof error === 'object') {
    const converted = convertedErrors().get(error) ?? convertToMcpError(error);
    convertedErrors().set(error, converted);
    return converted;
  }

  return convertToMcpError(error);
}

function convertToMcpError(error: unknown): McpError {
  if (error instanceof AuthorityDeniedError) {
    return new AuthorityDeniedMcpError(error);
  }

  if (error instanceof GuardError) {
    return new GuardLimitMcpError(error);
  }

  if (error instanceof AuthInternalError) {
    return fromAuthError(error);
  }

  if (error instanceof Error) {
    return new GenericServerError(error.message, error);
  }

  return new GenericServerError(String(error));
}

/**
 * Format error for MCP response
 */
export function formatMcpErrorResponse(error: any, isDevelopment = !isProduction()) {
  const mcpError = toMcpError(error);
  return mcpError.toMcpError(isDevelopment);
}

/**
 * Walk an error chain (cause / originalError) and return the most
 * user-friendly message available — preferring `PublicMcpError.getPublicMessage()`,
 * falling back to a wrapped `originalError`'s public message, and finally
 * to `error.message` / `String(error)`.
 *
 * Used by the CLI error formatter so that `this.fail(new PublicMcpError('X'))`
 * surfaces "X" rather than the wrapper's "Tool execution failed: Unknown error".
 *
 * Cycles in the chain (legal in JS — e.g. `e.cause = e`, or transitive
 * `a.cause = b; b.cause = a`) are short-circuited via a `WeakSet` of
 * already-visited error objects. The walker terminates immediately on
 * revisit instead of recursing further.
 */
export function extractPublicMessage(error: unknown): string {
  return extractPublicMessageImpl(error, new WeakSet<object>());
}

function extractPublicMessageImpl(error: unknown, visited: WeakSet<object>): string {
  if (error && typeof error === 'object') {
    if (visited.has(error)) {
      return 'Unknown error';
    }
    visited.add(error);
  }
  // 1. Direct PublicMcpError → its public message
  if (error instanceof PublicMcpError) {
    return error.getPublicMessage();
  }
  // 2. Internal McpError that wraps an originalError — prefer the inner one
  //    when it is a PublicMcpError. Covers `ToolExecutionError(PublicMcpError)`.
  if (error instanceof McpError) {
    const inner = (error as { originalError?: unknown }).originalError;
    if (inner !== undefined) {
      const innerMsg = extractPublicMessageImpl(inner, visited);
      if (innerMsg && innerMsg !== 'Unknown error') return innerMsg;
    }
    // Internal errors expose a sanitized public message, but the wrapped
    // `getPublicMessage()` prefix is more informative than "Unknown error".
    const own = error.getPublicMessage();
    if (own) return own;
  }
  // 3. Plain Error — surface .message; check for a `cause` chain.
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined) {
      const causeMsg = extractPublicMessageImpl(cause, visited);
      if (causeMsg && causeMsg !== 'Unknown error') return causeMsg;
    }
    if (error.message) return error.message;
  }
  // 4. Anything else — coerce to string.
  return error == null ? 'Unknown error' : String(error);
}
