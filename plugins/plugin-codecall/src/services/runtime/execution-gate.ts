// file: plugins/plugin-codecall/src/services/runtime/execution-gate.ts

import type { ReviewOptions, ToolHandler } from '@enclave-vm/core/worker';

import type { CodeCallHostFunction } from './runtime.types';

/** The error a script continuation gets for a host call made after its execution ended. */
export class ExecutionEndedError extends Error {
  readonly code = 'EXECUTION_ENDED';

  constructor(target: string) {
    super(`Execution ended: ${target} is not reachable after the script has returned`);
    this.name = 'ExecutionEndedError';
  }
}

/** What the gate saw when the execution ended. */
export interface ExecutionGateReport {
  /**
   * Tool calls that had started and not settled when the execution ended. Their effects are not
   * rolled back: a tool that was running may still complete after the script's result is out.
   */
  pendingToolCalls: number;
}

/**
 * The host side of one execution, closed when the run returns or its request is cancelled. Whatever ended
 * the run (a result, an error, a timeout or a cancel), a continuation of the script that is still scheduled reaches
 * neither a tool nor a host function from then on: every runtime gets the same guarantee, on top of
 * the runtime's own abort checks.
 */
export class ExecutionGate {
  private open = true;
  private scriptOver = false;
  private inFlightToolCalls = 0;
  private report?: ExecutionGateReport;

  /** Whether the execution is still running. */
  get isOpen(): boolean {
    return this.open;
  }

  /**
   * The tool handler, refusing a call once the execution has ended and counting calls in flight. A call that ends once
   * the script is over never settles for it.
   */
  guardToolHandler(handler: ToolHandler): ToolHandler {
    return async (...params: Parameters<ToolHandler>) => {
      const [toolName] = params;
      if (!this.open) throw new ExecutionEndedError(`tool "${String(toolName).slice(0, 128)}"`);
      this.inFlightToolCalls += 1;
      try {
        return await handler(...params);
      } finally {
        this.inFlightToolCalls -= 1;
        if (this.scriptOver) await new Promise<never>(() => undefined);
      }
    };
  }

  /** A host function, refusing a call once the execution has ended. */
  guardHostFunction(name: string, fn: CodeCallHostFunction): CodeCallHostFunction {
    return (...args: unknown[]) => {
      if (!this.open) throw new ExecutionEndedError(name);
      return fn(...args);
    };
  }

  /** The review hooks, which ask no reviewer about a script or call, and spend no approval, once the execution has ended. */
  guardReviewHooks({ pre, ...hooks }: ReviewOptions): ReviewOptions {
    if (!pre) return hooks;
    return {
      ...hooks,
      pre: async (input) => (this.open ? pre(input) : { decision: 'denied', reason: 'The execution has ended' }),
    };
  }

  /** The script is over: a call that ends from here on is not handed to it, see {@link guardToolHandler}. */
  endScript(): void {
    this.scriptOver = true;
  }

  /** End the execution. Idempotent: the first call's report is kept. */
  close(): ExecutionGateReport {
    if (!this.report) {
      this.open = false;
      this.report = { pendingToolCalls: this.inFlightToolCalls };
    }
    return this.report;
  }
}
