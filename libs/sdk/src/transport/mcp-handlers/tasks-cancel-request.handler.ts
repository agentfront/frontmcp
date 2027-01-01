import { CancelTaskRequestSchema, type CancelTaskRequest, type CancelTaskResult } from '@frontmcp/protocol';

import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';

export default function tasksCancelRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<CancelTaskRequest, CancelTaskResult> {
  const logger = scope.logger.child('tasks-cancel-request-handler');
  return {
    requestSchema: CancelTaskRequestSchema,
    handler: async (request, ctx) => {
      logger.info(`tasks/cancel: ${requestTextForLog(request.params?.taskId)}`);
      try {
        const result = await scope.runFlowForOutput('tasks:cancel', { request, ctx });
        return result as unknown as CancelTaskResult;
      } catch (e) {
        throw protocolErrorOf(e, answerContextOf(request.method, ctx, { logger }));
      }
    },
  } satisfies McpHandler<CancelTaskRequest, CancelTaskResult>;
}
