import { GetPromptRequestSchema, type GetPromptRequest, type GetPromptResult } from '@frontmcp/protocol';

import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function getPromptRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<GetPromptRequest, GetPromptResult> {
  const logger = scope.logger.child('get-prompt-request-handler');

  return {
    requestSchema: GetPromptRequestSchema,
    handler: async (request: GetPromptRequest, ctx) => {
      const promptName = request.params?.name || 'unknown';
      logger.info(`prompts/get: ${requestTextForLog(promptName)}`);
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('prompts:get-prompt', { request, ctx: withMcpSurface(scope, ctx) });
        logger.verbose('prompts/get completed', {
          prompt: requestTextForLog(promptName),
          durationMs: Date.now() - start,
        });
        return result;
      } catch (e) {
        // A request for client input, thrown or passed to this.fail(), is answered by the 2026-07-28 dispatcher;
        // anything else is the JSON-RPC error of its answer, logged once with the errorId the client sees
        throw protocolErrorOf(
          e,
          answerContextOf(request.method, ctx, {
            logger,
            sessions: scope.notifications,
            logContext: { flowName: 'prompts:get-prompt', prompt: promptName },
          }),
        );
      }
    },
  };
}
