/**
 * Error classes for approval operations.
 *
 * They are public MCP errors: a refusal is an answer for the caller, so its message reaches the
 * client as written, in every environment, instead of being wrapped as an internal server error.
 * Each lists the fields a client may read in `publicData()`, which go to `_meta` of a `tools/call`
 * error result and to `data` of a JSON-RPC error; the JSON-RPC code follows the HTTP status
 * (403 `-32003`, 400 `-32602`).
 *
 * @module @frontmcp/plugin-approval
 */

import { InternalMcpError, MCP_ERROR_CODES, PublicMcpError } from '@frontmcp/sdk';

import type { ApprovalScope } from './types';

/** Raised at startup for `ApprovalPlugin` options that cannot work, such as a webhook without a secret. */
export class ApprovalConfigurationError extends InternalMcpError {
  override readonly name = 'ApprovalConfigurationError';

  constructor(message: string) {
    super(message, 'APPROVAL_CONFIGURATION');
  }
}

/**
 * Base class for approval-related errors.
 */
export class ApprovalError extends PublicMcpError {
  constructor(message: string, code = 'APPROVAL_REQUIRED', statusCode = 403) {
    super(message, code, statusCode);
    this.name = 'ApprovalError';
  }
}

/**
 * Error thrown when tool approval is required but not granted.
 */
export class ApprovalRequiredError extends ApprovalError {
  constructor(
    public readonly details: {
      /** Tool identifier */
      toolId: string;
      /** Current approval state */
      state: 'pending' | 'denied' | 'expired';
      /** User-facing message */
      message: string;
      /** Available approval options (for UI) */
      approvalOptions?: {
        allowedScopes?: ApprovalScope[];
        defaultScope?: ApprovalScope;
        maxTtlMs?: number;
        category?: string;
        riskLevel?: string;
      };
    },
  ) {
    super(details.message);
    this.name = 'ApprovalRequiredError';
  }

  /**
   * What a client reads as `_meta.approval` (a JSON-RPC error's `data.approval`): the tool, the state of its
   * approval, and, unless it was denied, the grant a UI may offer the user (scopes and the longest TTL). An explicit
   * allow-list of `details`: the tool's `category` and `riskLevel` stay on the server.
   */
  override publicData(): { approval: ApprovalRequiredData } {
    const { toolId, state } = this.details;
    const approvalOptions = state === 'denied' ? undefined : this.details.approvalOptions;
    const options = approvalOptions && {
      ...(approvalOptions.allowedScopes !== undefined && { allowedScopes: approvalOptions.allowedScopes }),
      ...(approvalOptions.defaultScope !== undefined && { defaultScope: approvalOptions.defaultScope }),
      ...(approvalOptions.maxTtlMs !== undefined && { maxTtlMs: approvalOptions.maxTtlMs }),
    };
    return { approval: { tool: toolId, state, ...(options && { options }) } };
  }

  /** The JSON-RPC error, outside `tools/call`: `-32003` (forbidden), with the approval in `data`. */
  toJsonRpcError() {
    return { code: MCP_ERROR_CODES.FORBIDDEN, message: this.details.message, data: this.publicData() };
  }
}

/** `_meta.approval` of an `ApprovalRequiredError` answer. */
export interface ApprovalRequiredData {
  /** The full name of the tool that needs approval. */
  tool: string;
  state: 'pending' | 'denied' | 'expired';
  /** What the user may grant, for a UI; absent for a denial. */
  options?: {
    allowedScopes?: ApprovalScope[];
    defaultScope?: ApprovalScope;
    maxTtlMs?: number;
  };
}

/**
 * Error thrown when approval operation fails.
 */
export class ApprovalOperationError extends ApprovalError {
  constructor(
    public readonly operation: 'grant' | 'revoke' | 'query',
    public readonly reason: string,
  ) {
    super(`Approval ${operation} failed: ${reason}`, 'APPROVAL_OPERATION_FAILED', 400);
    this.name = 'ApprovalOperationError';
  }

  override publicData(): { operation: 'grant' | 'revoke' | 'query' } {
    return { operation: this.operation };
  }

  /** The JSON-RPC error: `-32602`, a grant, revoke or query the caller got wrong. */
  toJsonRpcError() {
    return { code: MCP_ERROR_CODES.INVALID_PARAMS, message: this.message, data: this.publicData() };
  }
}

/**
 * Error thrown when approval scope is not allowed.
 */
export class ApprovalScopeNotAllowedError extends ApprovalError {
  constructor(
    public readonly requestedScope: ApprovalScope,
    public readonly allowedScopes: ApprovalScope[],
  ) {
    super(
      `Approval scope '${requestedScope}' is not allowed for this tool. ` +
        `Allowed scopes: ${allowedScopes.join(', ')}`,
      'APPROVAL_SCOPE_NOT_ALLOWED',
      400,
    );
    this.name = 'ApprovalScopeNotAllowedError';
  }

  override publicData(): { requestedScope: ApprovalScope; allowedScopes: ApprovalScope[] } {
    return { requestedScope: this.requestedScope, allowedScopes: this.allowedScopes };
  }

  /** The JSON-RPC error: `-32602` (invalid params). */
  toJsonRpcError() {
    return { code: MCP_ERROR_CODES.INVALID_PARAMS, message: this.message, data: this.publicData() };
  }
}

/**
 * Error thrown when approval has expired.
 */
export class ApprovalExpiredError extends ApprovalError {
  constructor(
    public readonly toolId: string,
    public readonly expiredAt: number,
  ) {
    super(`Approval for tool '${toolId}' expired at ${new Date(expiredAt).toISOString()}`, 'APPROVAL_EXPIRED', 403);
    this.name = 'ApprovalExpiredError';
  }

  override publicData(): { tool: string; expiredAt: number } {
    return { tool: this.toolId, expiredAt: this.expiredAt };
  }

  /** The JSON-RPC error: `-32003` (forbidden). */
  toJsonRpcError() {
    return { code: MCP_ERROR_CODES.FORBIDDEN, message: this.message, data: this.publicData() };
  }
}

/**
 * Error thrown when PKCE challenge validation fails.
 */
export class ChallengeValidationError extends ApprovalError {
  constructor(
    public readonly reason: 'invalid' | 'expired' | 'not_found' | 'already_used' = 'invalid',
    message?: string,
  ) {
    super(message ?? `PKCE challenge validation failed: ${reason}`, 'CHALLENGE_VALIDATION_FAILED', 400);
    this.name = 'ChallengeValidationError';
  }

  override publicData(): { reason: 'invalid' | 'expired' | 'not_found' | 'already_used' } {
    return { reason: this.reason };
  }

  /** The JSON-RPC error: `-32602` (invalid params). */
  toJsonRpcError() {
    return { code: MCP_ERROR_CODES.INVALID_PARAMS, message: this.message, data: this.publicData() };
  }
}
