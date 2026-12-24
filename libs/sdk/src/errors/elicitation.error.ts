/**
 * Elicitation Error Classes
 *
 * Errors related to MCP elicitation requests.
 */

import { InternalMcpError, MCP_ERROR_CODES, PublicMcpError } from './mcp.error';

/**
 * Elicitation not supported error.
 *
 * Thrown when attempting to elicit from a client that does not support
 * elicitation, or when the transport is not available for elicitation.
 */
export class ElicitationNotSupportedError extends PublicMcpError {
  constructor(message = 'Client does not support elicitation') {
    super(message, 'ELICITATION_NOT_SUPPORTED', 400);
  }
}

/**
 * Elicitation fallback required.
 *
 * Thrown when elicitation is requested but the client doesn't support the
 * standard elicitation protocol. This is NOT a failure error - it triggers
 * the fallback flow where the tool returns instructions to the LLM, and
 * the LLM uses the sendElicitationResult tool to continue.
 *
 * This error carries all context needed to re-invoke the tool when
 * the result arrives via sendElicitationResult.
 */
export class ElicitationFallbackRequired extends PublicMcpError {
  constructor(
    /** Unique identifier for this elicitation request */
    public readonly elicitId: string,
    /** Message to display to the user */
    public readonly elicitMessage: string,
    /** JSON Schema for the expected response */
    public readonly schema: Record<string, unknown>,
    /** Name of the tool that requested elicitation */
    public readonly toolName: string,
    /** Original input arguments passed to the tool */
    public readonly toolInput: unknown,
    /** Time-to-live in milliseconds */
    public readonly ttl: number,
  ) {
    super('Elicitation fallback required', 'ELICITATION_FALLBACK', 200);
  }

  override getPublicMessage(): string {
    return this.elicitMessage;
  }
}

/**
 * Elicitation result refused: the caller answering is not the one the elicitation was asked of.
 *
 * A pending elicitation belongs to the session the server verified when the tool asked, or to the
 * authenticated caller when there was no session. A result from anyone else is refused, so one
 * caller cannot answer, and so complete, another caller's tool call.
 *
 * Mapped to JSON-RPC -32003 (FORBIDDEN).
 */
export class ElicitationNotOwnedError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;

  /** The elicitation the caller tried to answer */
  readonly elicitId: string;

  constructor(elicitId: string) {
    super(`Elicitation "${elicitId}" was not requested by this caller`, 'ELICITATION_NOT_OWNED', 403);
    this.elicitId = elicitId;
  }

  override publicData(): { elicitId: string } {
    return { elicitId: this.elicitId };
  }

  toJsonRpcError(): { code: number; message: string; data: { elicitId: string } } {
    return { code: this.mcpErrorCode, message: this.getPublicMessage(), data: this.publicData() };
  }
}

/**
 * A call whose question, or prompt for the client's model, is another one on each of its runs, so no answer is an
 * answer to the next one: it ends instead of asking on.
 */
export class ElicitationQuestionChangedError extends PublicMcpError {
  constructor(entryName: string) {
    super(
      `"${entryName}" asks another question each time it runs, so no answer completes it. ` +
        'The message and the schema of a question, or the messages of a prompt, must stay the same between the runs of a call.',
      'ELICITATION_QUESTION_CHANGED',
      500,
    );
  }
}

/**
 * Elicitation timeout error.
 *
 * Thrown when an elicitation request times out waiting for user response.
 * This error is thrown to kill the tool/agent execution memory and ensure
 * resources are properly cleaned up.
 */
export class ElicitationTimeoutError extends PublicMcpError {
  /** The ID of the timed-out elicitation request */
  readonly elicitId: string;

  /** The TTL that was exceeded (in milliseconds) */
  readonly ttl: number;

  constructor(elicitId: string, ttl: number) {
    super(`Elicitation request timed out after ${ttl}ms`, 'ELICITATION_TIMEOUT', 408);
    this.elicitId = elicitId;
    this.ttl = ttl;
  }

  override getPublicMessage(): string {
    return `Elicitation request timed out. The user did not respond within the allowed time (${Math.round(this.ttl / 1000)} seconds).`;
  }
}

/**
 * Elicitation store not initialized error.
 *
 * Thrown when attempting to access the elicitation store before scope initialization
 * has completed. Callers should await scope.ready before accessing elicitationStore.
 */
export class ElicitationStoreNotInitializedError extends InternalMcpError {
  constructor() {
    super(
      'ElicitationStore not initialized. Ensure scope.ready has resolved before accessing.',
      'ELICITATION_STORE_NOT_INITIALIZED',
    );
  }
}

/**
 * Elicitation disabled error.
 *
 * Thrown when attempting to use elicitation when it is disabled in server configuration.
 * To enable elicitation, set `elicitation: { enabled: true }` in @FrontMcp metadata.
 */
export class ElicitationDisabledError extends PublicMcpError {
  constructor() {
    super(
      'Elicitation is disabled in server configuration. Enable it via @FrontMcp({ elicitation: { enabled: true } })',
      'ELICITATION_DISABLED',
      400,
    );
  }

  override getPublicMessage(): string {
    return 'Elicitation is disabled on this server.';
  }
}

/**
 * Elicitation encryption error.
 *
 * Thrown when encryption/decryption fails for elicitation data,
 * typically when sessionId is missing or key derivation fails.
 */
export class ElicitationEncryptionError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(message: string, originalError?: Error) {
    super(message, 'ELICITATION_ENCRYPTION_ERROR');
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
 * Elicitation subscription error.
 *
 * Thrown when subscription to elicitation pub/sub channel fails.
 * This is distinct from timeout - it indicates a transport or infrastructure
 * failure rather than user non-response.
 */
export class ElicitationSubscriptionError extends InternalMcpError {
  /** The ID of the elicitation request that failed to subscribe */
  readonly elicitId: string;

  /** The underlying error that caused the subscription failure */
  readonly originalError?: Error;

  constructor(elicitId: string, originalError?: Error) {
    super(
      `Failed to subscribe to elicitation result: ${originalError?.message ?? 'Unknown error'}`,
      'ELICITATION_SUBSCRIPTION_ERROR',
    );
    this.elicitId = elicitId;
    this.originalError = originalError;
  }

  override getInternalMessage(): string {
    if (this.originalError?.stack) {
      return `${this.message}\n\nOriginal error:\n${this.originalError.stack}`;
    }
    return this.message;
  }
}
