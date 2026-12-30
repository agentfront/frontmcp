/**
 * @file remote.errors.ts
 * @description Error classes for remote MCP server connections and operations
 */

import { shownAddress, withoutPathOf, withShownAddress, withShownAddresses } from '@frontmcp/utils';

import { InternalMcpError, MCP_ERROR_CODES, PublicMcpError } from './mcp.error';

// ═══════════════════════════════════════════════════════════════════
// CONNECTION ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when connection to a remote MCP server fails
 */
export class RemoteConnectionError extends InternalMcpError {
  readonly appId: string;
  readonly url!: string;
  readonly originalError?: Error;

  constructor(appId: string, url: string, originalError?: Error) {
    const message = originalError?.message || 'Connection failed';
    const reason = originalError ? remoteFailureText(originalError, url) : message;
    super(
      `Failed to connect to remote MCP server "${appId}" at ${shownAddress(url)}: ${reason}`,
      'REMOTE_CONNECTION_ERROR',
    );
    this.appId = appId;
    // A printed error shows its enumerable fields, and an address can hold a key
    Object.defineProperties(this, {
      url: { value: url, enumerable: false },
      originalError: { value: originalError, enumerable: reason === message },
    });
  }
}

/**
 * For a remote MCP server that disconnects unexpectedly.
 *
 * @deprecated Nothing in FrontMCP throws it. Removed in the next major.
 */
export class RemoteDisconnectError extends InternalMcpError {
  readonly appId: string;
  readonly reason?: string;

  constructor(appId: string, reason?: string) {
    super(
      `Remote MCP server "${appId}" disconnected unexpectedly${reason ? `: ${reason}` : ''}`,
      'REMOTE_DISCONNECT_ERROR',
    );
    this.appId = appId;
    this.reason = reason;
  }
}

// ═══════════════════════════════════════════════════════════════════
// TIMEOUT ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when a remote MCP operation times out
 */
export class RemoteTimeoutError extends PublicMcpError {
  readonly appId: string;
  readonly operation: string;
  readonly timeoutMs: number;
  readonly mcpErrorCode = MCP_ERROR_CODES.INTERNAL_ERROR;

  constructor(appId: string, operation: string, timeoutMs: number) {
    super(`Remote operation "${operation}" on "${appId}" timed out after ${timeoutMs}ms`, 'REMOTE_TIMEOUT_ERROR', 504);
    this.appId = appId;
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

// ═══════════════════════════════════════════════════════════════════
// NOT FOUND ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when a tool is not found on the remote server
 */
export class RemoteToolNotFoundError extends PublicMcpError {
  readonly appId: string;
  readonly toolName: string;
  readonly mcpErrorCode = MCP_ERROR_CODES.METHOD_NOT_FOUND;

  constructor(appId: string, toolName: string) {
    super(`Tool "${toolName}" not found on remote server "${appId}"`, 'REMOTE_TOOL_NOT_FOUND', 404);
    this.appId = appId;
    this.toolName = toolName;
  }
}

/**
 * Error for a remote that answers with a question or a task: a gateway asks for neither, and has nobody to answer for.
 */
export class RemoteUnfinishedResultError extends PublicMcpError {
  constructor(appId: string, operation: string) {
    super(
      `Remote server "${appId}" did not finish "${operation}": it answered with a question or a task, not with a result`,
      'REMOTE_UNFINISHED_RESULT',
      502,
    );
  }
}

/**
 * Error thrown when a resource is not found on the remote server
 */
export class RemoteResourceNotFoundError extends PublicMcpError {
  readonly appId: string;
  readonly uri: string;
  readonly mcpErrorCode = MCP_ERROR_CODES.RESOURCE_NOT_FOUND;

  constructor(appId: string, uri: string) {
    super(`Resource "${uri}" not found on remote server "${appId}"`, 'REMOTE_RESOURCE_NOT_FOUND', 404);
    this.appId = appId;
    this.uri = uri;
  }
}

/**
 * Error thrown when a prompt is not found on the remote server
 */
export class RemotePromptNotFoundError extends PublicMcpError {
  readonly appId: string;
  readonly promptName: string;
  readonly mcpErrorCode = MCP_ERROR_CODES.METHOD_NOT_FOUND;

  constructor(appId: string, promptName: string) {
    super(`Prompt "${promptName}" not found on remote server "${appId}"`, 'REMOTE_PROMPT_NOT_FOUND', 404);
    this.appId = appId;
    this.promptName = promptName;
  }
}

// ═══════════════════════════════════════════════════════════════════
// AUTH ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when authentication to a remote server fails (missing credentials)
 */
export class RemoteAuthError extends PublicMcpError {
  readonly appId: string;
  readonly details?: string;
  readonly mcpErrorCode = MCP_ERROR_CODES.UNAUTHORIZED;

  constructor(appId: string, details?: string) {
    super(
      `Authentication failed for remote server "${appId}"${details ? `: ${details}` : ''}`,
      'REMOTE_AUTH_ERROR',
      401,
    );
    this.appId = appId;
    this.details = details;
  }
}

/**
 * For a failed authorization to a remote resource/tool (invalid/insufficient credentials).
 *
 * @deprecated Nothing in FrontMCP throws it. Removed in the next major.
 */
export class RemoteAuthorizationError extends PublicMcpError {
  readonly appId: string;
  readonly resource?: string;
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;

  constructor(appId: string, resource?: string) {
    super(
      `Access denied to remote server "${appId}"${resource ? ` for "${resource}"` : ''}`,
      'REMOTE_AUTHORIZATION_ERROR',
      403,
    );
    this.appId = appId;
    this.resource = resource;
  }
}

// ═══════════════════════════════════════════════════════════════════
// EXECUTION ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when a remote tool execution fails
 */
export class RemoteToolExecutionError extends PublicMcpError {
  readonly appId: string;
  readonly toolName: string;
  readonly originalError?: Error;
  readonly mcpErrorCode = MCP_ERROR_CODES.INTERNAL_ERROR;

  constructor(appId: string, toolName: string, originalError?: Error, url?: string) {
    const reason = callFailureText(originalError, url);
    super(
      `Remote tool "${toolName}" on "${appId}" failed: ${reason || 'Execution error'}`,
      'REMOTE_TOOL_EXECUTION_ERROR',
      500,
    );
    this.appId = appId;
    this.toolName = toolName;
    keepOriginalError(this, originalError, reason);
  }
}

/**
 * Error thrown when a remote resource read fails
 */
export class RemoteResourceReadError extends PublicMcpError {
  readonly appId: string;
  readonly uri: string;
  readonly originalError?: Error;
  readonly mcpErrorCode = MCP_ERROR_CODES.INTERNAL_ERROR;

  constructor(appId: string, uri: string, originalError?: Error, url?: string) {
    const reason = callFailureText(originalError, url);
    super(
      `Remote resource "${uri}" on "${appId}" read failed: ${reason || 'Read error'}`,
      'REMOTE_RESOURCE_READ_ERROR',
      500,
    );
    this.appId = appId;
    this.uri = uri;
    keepOriginalError(this, originalError, reason);
  }
}

/**
 * Error thrown when a remote prompt get fails
 */
export class RemotePromptGetError extends PublicMcpError {
  readonly appId: string;
  readonly promptName: string;
  readonly originalError?: Error;
  readonly mcpErrorCode = MCP_ERROR_CODES.INTERNAL_ERROR;

  constructor(appId: string, promptName: string, originalError?: Error, url?: string) {
    const reason = callFailureText(originalError, url);
    super(
      `Remote prompt "${promptName}" on "${appId}" get failed: ${reason || 'Get error'}`,
      'REMOTE_PROMPT_GET_ERROR',
      500,
    );
    this.appId = appId;
    this.promptName = promptName;
    keepOriginalError(this, originalError, reason);
  }
}

// ═══════════════════════════════════════════════════════════════════
// TRANSPORT ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * For a transport that fails to initialize.
 *
 * @deprecated Nothing in FrontMCP throws it. Removed in the next major.
 */
export class RemoteTransportError extends InternalMcpError {
  readonly appId: string;
  readonly transportType: string;
  readonly originalError?: Error;

  constructor(appId: string, transportType: string, originalError?: Error) {
    super(
      `Transport "${transportType}" initialization failed for "${appId}": ${originalError?.message || 'Unknown error'}`,
      'REMOTE_TRANSPORT_ERROR',
    );
    this.appId = appId;
    this.transportType = transportType;
    this.originalError = originalError;
  }
}

/**
 * For a transport type that is not supported.
 *
 * @deprecated Nothing in FrontMCP throws it. Removed in the next major.
 */
export class RemoteUnsupportedTransportError extends PublicMcpError {
  readonly transportType: string;

  constructor(transportType: string) {
    super(`Unsupported remote transport type: "${transportType}"`, 'REMOTE_UNSUPPORTED_TRANSPORT', 400);
    this.transportType = transportType;
  }
}

// ═══════════════════════════════════════════════════════════════════
// CAPABILITY ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when capability discovery fails
 */
export class RemoteCapabilityDiscoveryError extends InternalMcpError {
  readonly appId: string;
  readonly originalError?: Error;

  constructor(appId: string, originalError?: Error) {
    super(
      `Failed to discover capabilities for remote server "${appId}": ${originalError?.message || 'Unknown error'}`,
      'REMOTE_CAPABILITY_DISCOVERY_ERROR',
    );
    this.appId = appId;
    this.originalError = originalError;
  }
}

/**
 * For a remote server that doesn't support a required capability.
 *
 * @deprecated Nothing in FrontMCP throws it. Removed in the next major.
 */
export class RemoteCapabilityNotSupportedError extends PublicMcpError {
  readonly appId: string;
  readonly capability: string;

  constructor(appId: string, capability: string) {
    super(
      `Remote server "${appId}" does not support capability: ${capability}`,
      'REMOTE_CAPABILITY_NOT_SUPPORTED',
      400,
    );
    this.appId = appId;
    this.capability = capability;
  }
}

// ═══════════════════════════════════════════════════════════════════
// CONFIGURATION ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * For an invalid remote app configuration.
 *
 * @deprecated Nothing in FrontMCP throws it. Removed in the next major.
 */
export class RemoteConfigurationError extends PublicMcpError {
  readonly appId: string;
  readonly configField?: string;
  readonly details?: string;

  constructor(appId: string, configField?: string, details?: string) {
    const message = configField
      ? `Invalid configuration for remote app "${appId}": field "${configField}"${details ? ` - ${details}` : ''}`
      : `Invalid configuration for remote app "${appId}"${details ? `: ${details}` : ''}`;
    super(message, 'REMOTE_CONFIGURATION_ERROR', 400);
    this.appId = appId;
    this.configField = configField;
    this.details = details;
  }
}

/**
 * Error thrown when remote app is not connected
 */
export class RemoteNotConnectedError extends PublicMcpError {
  readonly appId: string;

  constructor(appId: string) {
    super(`Remote app "${appId}" is not connected`, 'REMOTE_NOT_CONNECTED', 503);
    this.appId = appId;
  }
}

// ═══════════════════════════════════════════════════════════════════
// RETRY ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when retry options are invalid (e.g., maxAttempts < 1).
 */
export class InvalidRetryOptionsError extends InternalMcpError {
  readonly option: string;
  readonly value: unknown;

  constructor(option: string, value: unknown, reason: string) {
    super(`Invalid retry option "${option}" (value: ${value}): ${reason}`, 'INVALID_RETRY_OPTIONS');
    this.option = option;
    this.value = value;
  }
}

/**
 * Why a connection failed, for a log or an error of ours: each address in it is named by its host, and the path of
 * `url` is left out. What the remote answered inside MCP stays whole but for the configured address, and so do the other
 * addresses in the reason why its sign-in is refused.
 */
export function remoteFailureText(error: Error, url: string): string {
  const text = withShownAddress(error.message || 'Connection failed', url);
  if (isMcpAnswer(error)) return text;
  return withoutPathOf(error instanceof RemoteAuthError ? text : withShownAddresses(text), url);
}

/** The words of the protocol client about a redirect that it does not follow. */
const REDIRECT_TARGET = /Redirect to (?:plain http not followed; try )?https?:\/\/\S+/g;

/**
 * The text of a failed request to the connected remote at `url`: what the remote answered inside MCP as it came, any
 * other text without the path of `url` and of a redirect's target.
 */
export function callFailureText(error: Error | undefined, url = ''): string | undefined {
  if (!error?.message || isMcpAnswer(error)) return error?.message;
  const text = error.message.replace(REDIRECT_TARGET, (words) => withShownAddresses(words));
  return withoutPathOf(withShownAddress(text, url), url);
}

function isMcpAnswer({ name, message }: Error): boolean {
  return ['McpError', 'McpStatelessError'].includes(name) || String(message).includes('"jsonrpc"');
}

/** Keeps `originalError` on `failure`, whose printed form shows it only where `shownText` is its whole text. */
function keepOriginalError(failure: Error, originalError: Error | undefined, shownText: string | undefined): void {
  Object.defineProperty(failure, 'originalError', {
    value: originalError,
    enumerable: shownText === originalError?.message,
  });
}
