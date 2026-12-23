import type { CallToolResult } from '@frontmcp/protocol';

import type { FrontMcpLogger } from '../../common';
import { toMcpAnswer } from '../../errors';
import { resultTextOf } from '../../errors/mcp-answer';
import { respondedResultOf, toolCallAnswer } from '../../transport/mcp-handlers/call-tool-error.utils';
import type { TaskJsonRpcError, TaskOutcome, TaskRecord } from '../task.types';

/**
 * How a run that threw ended: with the answer an inline call gets (`toMcpAnswer`), stored as it is, an `isError` result
 * or the JSON-RPC error of a protocol-level one (a missing client capability is -32021 here too).
 */
export function failedRunOutcome(err: unknown, params: Record<string, unknown>, logger?: FrontMcpLogger): TaskOutcome {
  const options = { toolName: String(params['name'] ?? 'unknown'), logger };
  const responded = respondedResultOf(err, options);
  if (responded) return { kind: 'ok', data: responded };
  const answer = toolCallAnswer(err, options);
  if (answer.outcome === 'result') return { kind: 'ok', data: answer.result };
  if (answer.outcome === 'protocol') return { kind: 'error', error: answer.jsonRpc as TaskJsonRpcError };
  const error = toJsonRpcError(new Error('A task cannot ask for input outside protocol 2026-07-28'));
  return { kind: 'error', error };
}

/** The terminal state of a task whose run ended with `outcome`. */
export function endOfRun(outcome: TaskOutcome): Pick<TaskRecord, 'status' | 'statusMessage' | 'outcome'> {
  if (outcome.kind === 'error') return { status: 'failed', statusMessage: outcome.error.message, outcome };
  const failed = (outcome.data as CallToolResult | undefined)?.isError === true;
  return {
    status: failed ? 'failed' : 'completed',
    statusMessage: failed ? 'Tool execution returned isError: true' : undefined,
    outcome,
  };
}

/** The JSON-RPC error a failure of the task's own bookkeeping answers with: masked in production, as on every path. */
export function toJsonRpcError(err: unknown, logger?: FrontMcpLogger): TaskJsonRpcError {
  const answer = toMcpAnswer(err, { method: 'tools/call', ...(logger ? { logger } : {}) });
  if (answer.outcome === 'protocol') return answer.jsonRpc as TaskJsonRpcError;
  if (answer.outcome === 'result') {
    return { code: -32603, message: resultTextOf(answer.result), data: answer.result._meta };
  }
  return { code: -32603, message: answer.signal.message };
}
