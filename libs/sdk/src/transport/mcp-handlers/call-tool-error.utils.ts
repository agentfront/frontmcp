/** What a `tools/call` answers when its flow throws, shared by the inline handler and the task runner. */

import { CallToolResultSchema, McpError, type CallToolResult } from '@frontmcp/protocol';

import { FlowControl, type FrontMcpLogger } from '../../common';
import { InternalMcpError, toMcpAnswer, type McpAnswer } from '../../errors';

export interface ToolCallErrorOptions {
  toolName: string;
  logger?: FrontMcpLogger;
  /** The request's protocol revision, when the dispatcher set it. */
  protocolVersion?: string;
}

/**
 * The result a `this.respond(value)` that escaped the flow stands for: the value when it is a valid
 * `CallToolResult`, else an internal error's result. `undefined` for anything else.
 */
export function respondedResultOf(error: unknown, options: ToolCallErrorOptions): CallToolResult | undefined {
  if (!(error instanceof FlowControl) || error.type !== 'respond') return undefined;
  const parsed = CallToolResultSchema.safeParse(error.output);
  if (parsed.success) return parsed.data;
  options.logger?.error('FlowControl.respond has invalid output', {
    tool: options.toolName,
    validationErrors: parsed.error.issues,
  });
  const answer = toolCallAnswer(new InternalMcpError('FlowControl output is not a valid CallToolResult'), options);
  return answer.outcome === 'result' ? answer.result : undefined;
}

/** The answer a `tools/call` flow error gets (see `toMcpAnswer`). */
export function toolCallAnswer(error: unknown, options: ToolCallErrorOptions): McpAnswer {
  const { toolName, logger, protocolVersion } = options;
  if (error instanceof FlowControl && error.type !== 'fail') {
    logger?.warn(`FlowControl ended with type: ${error.type}`, { tool: toolName, type: error.type });
  }
  return toMcpAnswer(error, {
    method: 'tools/call',
    entryName: toolName,
    ...(protocolVersion ? { protocolVersion } : {}),
    ...(logger ? { logger } : {}),
    logContext: { toolName },
  });
}

/**
 * The `CallToolResult` for a flow error. A protocol error is thrown as the JSON-RPC error the transport sends, and a
 * request for client input (protocol 2026-07-28) is thrown as it is, for the dispatcher to answer.
 */
export function toolCallErrorResult(error: unknown, options: ToolCallErrorOptions): CallToolResult {
  const responded = respondedResultOf(error, options);
  if (responded) return responded;
  const answer = toolCallAnswer(error, options);
  if (answer.outcome === 'result') return answer.result;
  if (answer.outcome === 'signal') throw answer.signal;
  throw new McpError(answer.jsonRpc.code, answer.jsonRpc.message, answer.jsonRpc.data);
}
