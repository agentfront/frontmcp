import { GetTaskRequestSchema, type GetTaskRequest, type GetTaskResult } from '@frontmcp/protocol';

import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';

export default function tasksGetRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<GetTaskRequest, GetTaskResult> {
  const logger = scope.logger.child('tasks-get-request-handler');
  return {
    requestSchema: GetTaskRequestSchema,
    handler: async (request, ctx) => {
      logger.verbose(`tasks/get: ${requestTextForLog(request.params?.taskId)}`);
      try {
        const result = await scope.runFlowForOutput('tasks:get', { request, ctx });
        return result as unknown as GetTaskResult;
      } catch (e) {
        throw protocolErrorOf(e, answerContextOf(request.method, ctx, { logger }));
      }
    },
  } satisfies McpHandler<GetTaskRequest, GetTaskResult>;
}
