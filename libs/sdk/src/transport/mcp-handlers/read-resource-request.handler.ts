// file: libs/sdk/src/transport/mcp-handlers/read-resource-request.handler.ts

import { ReadResourceRequestSchema, type ReadResourceRequest, type ReadResourceResult } from '@frontmcp/protocol';

import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function readResourceRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ReadResourceRequest, ReadResourceResult> {
  const logger = scope.logger.child('read-resource-request-handler');

  return {
    requestSchema: ReadResourceRequestSchema,
    handler: async (request: ReadResourceRequest, ctx) => {
      const uri = request.params?.uri || 'unknown';
      logger.info(`resources/read: ${requestTextForLog(uri)}`);
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('resources:read-resource', {
          request,
          ctx: withMcpSurface(scope, ctx),
        });
        logger.verbose('resources/read completed', { uri: requestTextForLog(uri), durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // A request for client input, thrown or passed to this.fail(), is answered by the 2026-07-28 dispatcher;
        // anything else is the JSON-RPC error of its answer, logged once with the errorId the client sees
        throw protocolErrorOf(
          e,
          answerContextOf(request.method, ctx, {
            logger,
            sessions: scope.notifications,
            logContext: { flowName: 'resources:read-resource', uri: uri },
          }),
        );
      }
    },
  };
}
