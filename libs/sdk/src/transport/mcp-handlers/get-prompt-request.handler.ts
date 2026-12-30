import { GetPromptRequestSchema, type GetPromptRequest, type GetPromptResult } from '@frontmcp/protocol';

import { ErrorHandler, isMrtrSignal } from '../../errors';
import { textForLog } from '../../scope/flows/log-text';
import { errorBehindFlowControl, toReportedError, toSdkMcpError } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';

export default function getPromptRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<GetPromptRequest, GetPromptResult> {
  const logger = scope.logger.child('get-prompt-request-handler');
  const errorHandler = new ErrorHandler({ logger });

  return {
    requestSchema: GetPromptRequestSchema,
    handler: async (request: GetPromptRequest, ctx) => {
      const promptName = textForLog(request.params?.name) || 'unknown';
      logger.info(`prompts/get: ${promptName}`);
      const start = Date.now();
      try {
        const result = await scope.runFlowForOutput('prompts:get-prompt', { request, ctx: withMcpSurface(scope, ctx) });
        logger.verbose('prompts/get completed', { prompt: promptName, durationMs: Date.now() - start });
        return result;
      } catch (e) {
        // MRTR signals, thrown or passed to this.fail(), are answered by the 2026-07-28 dispatcher
        const cause = errorBehindFlowControl(e);
        if (isMrtrSignal(cause)) throw cause;
        const failure = toReportedError(cause);
        errorHandler.logError(failure, { flowName: 'prompts:get-prompt', prompt: promptName });
        throw toSdkMcpError(failure);
      }
    },
  };
}
