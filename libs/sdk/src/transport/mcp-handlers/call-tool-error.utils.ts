/** What a `tools/call` answers when its flow throws, shared by the inline handler and the task runner. */

import { CallToolResultSchema, frameworkMcpError, type CallToolResult } from '@frontmcp/protocol';

import { FlowControl, type FrontMcpLogger } from '../../common';
import { InternalMcpError, toMcpAnswer, type AnswerClient, type McpAnswer } from '../../errors';
import { dataForLog, requestTextForLog } from '../../logger/request-text';

export interface ToolCallErrorOptions {
  toolName: string;
  logger?: FrontMcpLogger;
  /** The request's protocol revision, when the dispatcher set it. */
  protocolVersion?: string;
  /**
   * What the client can take (`answerClientOf`). The task runner passes none: a task's stored outcome never asks the
   * client for input, so an error the user must act on is stored as its `isError` result.
   */
  client?: AnswerClient;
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
    tool: requestTextForLog(options.toolName),
    validationErrors: dataForLog(parsed.error.issues),
  });
  const answer = toolCallAnswer(new InternalMcpError('FlowControl output is not a valid CallToolResult'), options);
  return answer.outcome === 'result' ? answer.result : undefined;
}

/** The answer a `tools/call` flow error gets (see `toMcpAnswer`). */
export function toolCallAnswer(error: unknown, options: ToolCallErrorOptions): McpAnswer {
  const { toolName, logger, protocolVersion, client } = options;
  if (error instanceof FlowControl && error.type !== 'fail') {
    logger?.warn(`FlowControl ended with type: ${error.type}`, { tool: requestTextForLog(toolName), type: error.type });
  }
  return toMcpAnswer(error, {
    method: 'tools/call',
    entryName: toolName,
    ...(protocolVersion ? { protocolVersion } : {}),
    ...(logger ? { logger } : {}),
    ...(client ? { client } : {}),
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
  throw frameworkMcpError(answer.jsonRpc.code, answer.jsonRpc.message, answer.jsonRpc.data);
}
