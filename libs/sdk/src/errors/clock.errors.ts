import { InternalMcpError } from './mcp.error';

/** Thrown at startup when the store of the server's clock can't be used. */
export class ClockStoreError extends InternalMcpError {
  constructor(reason: string) {
    super(`The clock of the server cannot keep its time: ${reason}`, 'CLOCK_STORE_INVALID');
  }
}

/** Thrown by work of the clock that goes on after its limit, although its `signal` aborted. */
export class ClockedRunOverdueError extends InternalMcpError {
  constructor(minutes: number) {
    super(`it did not end within ${minutes} minutes`, 'CLOCKED_RUN_OVERDUE');
  }
}

/** Thrown once a tick of the clock is over when some of its work failed; the log says why. */
export class ClockTickError extends InternalMcpError {
  constructor(readonly failed: readonly string[]) {
    super(`Some work of the clock failed: ${failed.join(', ')}. The server log says why`, 'CLOCK_TICK_FAILED');
  }
}
