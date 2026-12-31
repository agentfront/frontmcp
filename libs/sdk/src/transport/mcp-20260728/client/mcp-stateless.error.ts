export class McpStatelessError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
    /** The HTTP status of a response that wasn't a success, and the wait its `Retry-After` asked for. */
    readonly http?: { status: number; retryAfterMs?: number },
  ) {
    super(message);
    this.name = 'McpStatelessError';
  }
}
