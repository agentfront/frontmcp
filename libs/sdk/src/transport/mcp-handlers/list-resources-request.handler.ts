// file: libs/sdk/src/transport/mcp-handlers/list-resources-request.handler.ts

import { ListResourcesRequestSchema, type ListResourcesRequest, type ListResourcesResult } from '@frontmcp/protocol';

import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function listResourcesRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ListResourcesRequest, ListResourcesResult> {
  const logger = scope.logger.child('list-resources-request-handler');

  return {
    requestSchema: ListResourcesRequestSchema,
    handler: async (request: ListResourcesRequest, ctx) => {
      logger.verbose('resources/list requested');
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('resources:list-resources', {
          request,
          ctx: withMcpSurface(scope, ctx),
        });
        logger.verbose('resources/list completed', { durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // Masked in production and answered with data.code, as on every other path
        throw protocolErrorOf(e, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
