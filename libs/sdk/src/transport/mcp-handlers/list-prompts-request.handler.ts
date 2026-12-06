import { ListPromptsRequestSchema, type ListPromptsRequest, type ListPromptsResult } from '@frontmcp/protocol';

import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function listPromptsRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ListPromptsRequest, ListPromptsResult> {
  const logger = scope.logger.child('list-prompts-request-handler');

  return {
    requestSchema: ListPromptsRequestSchema,
    handler: async (request: ListPromptsRequest, ctx) => {
      logger.verbose('prompts/list requested');
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('prompts:list-prompts', {
          request,
          ctx: withMcpSurface(scope, ctx),
        });
        logger.verbose('prompts/list completed', { durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // Masked in production and answered with data.code, as on every other path
        throw protocolErrorOf(e, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
