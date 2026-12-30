// file: libs/sdk/src/transport/mcp-handlers/read-resource-request.handler.ts

import { ReadResourceRequestSchema, type ReadResourceRequest, type ReadResourceResult } from '@frontmcp/protocol';

import { ErrorHandler, isMrtrSignal } from '../../errors';
import { textForLog } from '../../scope/flows/log-text';
import { errorBehindFlowControl, toReportedError, toSdkMcpError } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function readResourceRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ReadResourceRequest, ReadResourceResult> {
  const logger = scope.logger.child('read-resource-request-handler');
  const errorHandler = new ErrorHandler({ logger });

  return {
    requestSchema: ReadResourceRequestSchema,
    handler: async (request: ReadResourceRequest, ctx) => {
      const uri = textForLog(request.params?.uri) || 'unknown';
      logger.info(`resources/read: ${uri}`);
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('resources:read-resource', {
          request,
          ctx: withMcpSurface(scope, ctx),
        });
        logger.verbose('resources/read completed', { uri, durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // MRTR signals, thrown or passed to this.fail(), are answered by the 2026-07-28 dispatcher
        const cause = errorBehindFlowControl(e);
        if (isMrtrSignal(cause)) throw cause;
        const failure = toReportedError(cause);
        errorHandler.logError(failure, { flowName: 'resources:read-resource', uri });
        // Preserve structured JSON-RPC codes (e.g. AuthorityDeniedError -32003,
        // ResourceNotFoundError -32002) instead of letting the generic dispatch
        // flatten them to -32603 — mirrors the skills/load handler.
        throw toSdkMcpError(failure);
      }
    },
  };
}
