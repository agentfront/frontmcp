import { CompleteRequestSchema, type CompleteRequest, type CompleteResult } from '@frontmcp/protocol';

import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function completeRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<CompleteRequest, CompleteResult> {
  const logger = scope.logger.child('complete-request-handler');

  return {
    requestSchema: CompleteRequestSchema,
    handler: async (request: CompleteRequest, ctx) => {
      logger.verbose('completion/complete requested');
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('completion:complete', {
          request,
          ctx: withMcpSurface(scope, ctx),
        });
        logger.verbose('completion/complete completed', { durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // Masked in production and answered with data.code, as on every other path
        throw protocolErrorOf(e, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
