/**
 * @file remote.errors.ts
 * @description Error classes for remote MCP server connections and operations
 */

import { remoteUrlForLog } from '../utils/remote-url';
import { InternalMcpError, MCP_ERROR_CODES, PublicMcpError } from './mcp.error';

// ═══════════════════════════════════════════════════════════════════
// CONNECTION ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * Error thrown when connection to a remote MCP server fails
 */
export class RemoteConnectionError extends InternalMcpError {
  readonly appId: string;
  readonly url: string;
  readonly originalError?: Error;

  constructor(appId: string, url: string, originalError?: Error) {
    super(
      `Failed to connect to remote MCP server "${appId}" at ${remoteUrlForLog(url)}: ${originalError?.message || 'Connection failed'}`,
      'REMOTE_CONNECTION_ERROR',
    );
    this.appId = appId;
    this.url = url;
    this.originalError = originalError;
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
  /** -32602, as the MCP spec answers an unknown tool (not -32601, which means an unknown method). */
  readonly mcpErrorCode = MCP_ERROR_CODES.INVALID_PARAMS;
  /** A protocol error in `tools/call`, as an unknown local tool is. */
  override readonly outcome = 'protocol';

  constructor(appId: string, toolName: string) {
    super(`Tool "${toolName}" not found on remote server "${appId}"`, 'REMOTE_TOOL_NOT_FOUND', 404);
    this.appId = appId;
    this.toolName = toolName;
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
  /** -32602, as the MCP spec answers an unknown prompt (not -32601, which means an unknown method). */
  readonly mcpErrorCode = MCP_ERROR_CODES.INVALID_PARAMS;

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
  /** The OAuth error code the remote's authorization server answered with, when well formed. */
  readonly error?: string;
  /** The remote authorization server's `error_description`: untrusted text, cleaned and cut to 200 characters. */
  readonly errorDescription?: string;
  readonly mcpErrorCode = MCP_ERROR_CODES.UNAUTHORIZED;

  constructor(appId: string, details?: string, remote: { error?: string; errorDescription?: string } = {}) {
    super(
      `Authentication failed for remote server "${appId}"${details ? `: ${details}` : ''}`,
      'REMOTE_AUTH_ERROR',
      401,
    );
    this.appId = appId;
    this.details = details;
    this.error = remote.error;
    this.errorDescription = remote.errorDescription;
  }
}

// ═══════════════════════════════════════════════════════════════════
// EXECUTION ERRORS
// ═══════════════════════════════════════════════════════════════════

/**
 * What the client reads of the failure a remote answered with: the text of a JSON-RPC "invalid params" error, which
 * says how to correct the call. Any other text is for the log: `originalError` keeps it.
 */
function remoteFailureText(originalError: Error | undefined): string {
  const invalidParams = (originalError as { code?: unknown } | undefined)?.code === MCP_ERROR_CODES.INVALID_PARAMS;
  return invalidParams ? `failed: ${originalError?.message}` : 'failed';
}

/**
 * Error thrown when a remote tool execution fails
 */
export class RemoteToolExecutionError extends PublicMcpError {
  readonly appId: string;
  readonly toolName: string;
  readonly originalError?: Error;
  readonly mcpErrorCode = MCP_ERROR_CODES.INTERNAL_ERROR;

  constructor(appId: string, toolName: string, originalError?: Error) {
    super(
      `Remote tool "${toolName}" on "${appId}" ${remoteFailureText(originalError)}`,
      'REMOTE_TOOL_EXECUTION_ERROR',
      500,
    );
    this.appId = appId;
    this.toolName = toolName;
    this.originalError = originalError;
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

  constructor(appId: string, uri: string, originalError?: Error) {
    super(
      `Remote resource "${uri}" on "${appId}" read ${remoteFailureText(originalError)}`,
      'REMOTE_RESOURCE_READ_ERROR',
      500,
    );
    this.appId = appId;
    this.uri = uri;
    this.originalError = originalError;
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

  constructor(appId: string, promptName: string, originalError?: Error) {
    super(
      `Remote prompt "${promptName}" on "${appId}" get ${remoteFailureText(originalError)}`,
      'REMOTE_PROMPT_GET_ERROR',
      500,
    );
    this.appId = appId;
    this.promptName = promptName;
    this.originalError = originalError;
  }
}

// ═══════════════════════════════════════════════════════════════════
// TRANSPORT ERRORS
// ═══════════════════════════════════════════════════════════════════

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

// ═══════════════════════════════════════════════════════════════════
// CONFIGURATION ERRORS
// ═══════════════════════════════════════════════════════════════════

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
