/**
 * What a request handler throws for a failure: the JSON-RPC error of the error's answer (`toMcpAnswer`), so every
 * method answers an error class the same, masked in production, with `data.code` and `data.errorId`.
 *
 * @module transport/mcp-handlers/mcp-error.utils
 */

import { McpError } from '@frontmcp/protocol';

import { toMcpAnswer, type AnswerLogger, type McpAnswerContext } from '../../errors';
import { failureOf, resultTextOf } from '../../errors/mcp-answer';

/** The context a handler answers with: its method, and the protocol revision the dispatcher put on `ctx`. */
export function answerContextOf(
  method: string,
  ctx: unknown,
  options: { logger?: AnswerLogger; logContext?: Record<string, unknown> } = {},
): McpAnswerContext {
  const protocolVersion = (ctx as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  return {
    method,
    ...(typeof protocolVersion === 'string' ? { protocolVersion } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.logContext ? { logContext: options.logContext } : {}),
  };
}

/**
 * The error a handler throws for a failure: a request for client input as it is (the 2026-07-28 dispatcher answers
 * it with an `input_required` result), otherwise the protocol `McpError` of its answer. The answer's error is logged
 * once, with the `errorId` the client sees, when `context.logger` is set.
 */
export function protocolErrorOf(error: unknown, context: McpAnswerContext): Error {
  const answer = toMcpAnswer(error, context);
  if (answer.outcome === 'signal') return answer.signal;
  if (answer.outcome === 'result') {
    // Only `tools/call` answers with a result; its handler turns the answer into one itself
    const text = resultTextOf(answer.result);
    return new McpError(-32603, text, answer.result._meta);
  }
  return new McpError(answer.jsonRpc.code, answer.jsonRpc.message, answer.jsonRpc.data);
}

/**
 * The protocol `McpError` a handler that does not name its method throws: the answer `toMcpAnswer` gives the error.
 * Prefer `protocolErrorOf` with the request's method and logger.
 */
export function toSdkMcpError(error: unknown): McpError {
  const answered = protocolErrorOf(error, { method: 'unknown' });
  return answered instanceof McpError ? answered : new McpError(-32603, answered.message);
}

/** The error a failed flow stands for (see `failureOf`). */
export const errorBehindFlowControl = failureOf;
