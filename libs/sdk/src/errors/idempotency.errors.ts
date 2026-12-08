import { PublicMcpError } from './mcp.error';

/** An idempotency key sent again for the same tool with other arguments: a key names one call, never two. */
export class IdempotencyKeyConflictError extends PublicMcpError {
  constructor(readonly toolName: string) {
    super(
      `The idempotency key was already used for a call to "${toolName}" with other arguments`,
      'IDEMPOTENCY_KEY_CONFLICT',
      409,
      undefined,
      { say: 'Send a new idempotency key for a call with new arguments, or resend the first call unchanged' },
    );
  }

  override publicData(): { tool: string } {
    return { tool: this.toolName };
  }
}

/** A call with this idempotency key is still running: its result is replayed once it finishes. */
export class IdempotencyKeyInProgressError extends PublicMcpError {
  constructor(readonly toolName: string) {
    super(
      `A call to "${toolName}" with this idempotency key is still running`,
      'IDEMPOTENCY_KEY_IN_PROGRESS',
      409,
      undefined,
      { say: 'Wait a moment, then send the same call with the same key again to get its result' },
    );
  }

  override publicData(): { tool: string } {
    return { tool: this.toolName };
  }
}
