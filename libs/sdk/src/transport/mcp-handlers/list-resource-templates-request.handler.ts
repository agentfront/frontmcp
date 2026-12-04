// file: libs/sdk/src/transport/mcp-handlers/list-resource-templates-request.handler.ts

import {
  ListResourceTemplatesRequestSchema,
  type ListResourceTemplatesRequest,
  type ListResourceTemplatesResult,
} from '@frontmcp/protocol';

import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function listResourceTemplatesRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ListResourceTemplatesRequest, ListResourceTemplatesResult> {
  const logger = scope.logger.child('list-resource-templates-request-handler');

  return {
    requestSchema: ListResourceTemplatesRequestSchema,
    handler: async (request: ListResourceTemplatesRequest, ctx) => {
      logger.verbose('resources/listTemplates requested');
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('resources:list-resource-templates', {
          request,
          ctx: withMcpSurface(scope, ctx),
        });
        logger.verbose('resources/listTemplates completed', { durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // Masked in production and answered with data.code, as on every other path
        throw protocolErrorOf(e, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
