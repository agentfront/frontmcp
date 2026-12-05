import { ListToolsRequestSchema, type ListToolsRequest, type ListToolsResult } from '@frontmcp/protocol';

import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function listToolsRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ListToolsRequest, ListToolsResult> {
  const logger = scope.logger.child('list-tools-request-handler');

  return {
    requestSchema: ListToolsRequestSchema,
    handler: async (request: ListToolsRequest, ctx) => {
      logger.verbose('tools/list requested');
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('tools:list-tools', { request, ctx: withMcpSurface(scope, ctx) });
        logger.verbose('tools/list completed', { durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // Masked in production and answered with data.code, as on every other path
        throw protocolErrorOf(e, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
