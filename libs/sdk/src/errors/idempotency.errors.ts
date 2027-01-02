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

/** The server that ran a call with this idempotency key stopped before `execute()` returned: it may have run. */
export class IdempotencyOutcomeUnknownError extends PublicMcpError {
  constructor(readonly toolName: string) {
    super(
      `The server running a call to "${toolName}" with this idempotency key stopped before the call finished, ` +
        'so whether the tool ran is unknown; it was not run again',
      'IDEMPOTENCY_OUTCOME_UNKNOWN',
      409,
      undefined,
      { say: 'Check whether the call took effect, then send it with a new idempotency key if it did not' },
    );
  }

  override publicData(): { tool: string } {
    return { tool: this.toolName };
  }
}

/** A call with this idempotency key finished, but its result is not kept: it is too large, or newer ones took its place. */
export class IdempotencyResultNotKeptError extends PublicMcpError {
  constructor(readonly toolName: string) {
    super(
      `A call to "${toolName}" with this idempotency key already finished, and its result is no longer kept; ` +
        'it was not run again',
      'IDEMPOTENCY_RESULT_NOT_KEPT',
      409,
      undefined,
      { say: 'Look up what the first call did; send a new idempotency key only to run the tool once more' },
    );
  }

  override publicData(): { tool: string } {
    return { tool: this.toolName };
  }
}

/** No further idempotency key can be remembered now, so the call did not run: with it, a repeat could run it twice. */
export class IdempotencyLimitError extends PublicMcpError {
  constructor(
    readonly toolName: string,
    /** The option that holds the limit. */
    readonly limit: 'maxKeys' | 'maxKeysPerCaller',
  ) {
    super(
      `Too many calls with an idempotency key in the last minutes, so the call to "${toolName}" did not run`,
      'IDEMPOTENCY_LIMIT_REACHED',
      429,
      undefined,
      { say: 'Send the same call with the same key again in ten minutes' },
    );
  }

  override publicData(): { tool: string; limit: string } {
    return { tool: this.toolName, limit: this.limit };
  }
}
