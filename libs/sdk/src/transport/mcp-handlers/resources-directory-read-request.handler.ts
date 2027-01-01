import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import {
  ResourcesDirectoryReadRequestSchema,
  ResourcesDirectoryReadResultSchema,
  type ResourcesDirectoryReadRequest,
  type ResourcesDirectoryReadResult,
} from './skills-mcp.types';

/** MCP handler for `resources/directory/read` (SEP-2640): runs the `resources:read-directory` flow. */
export default function resourcesDirectoryReadRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ResourcesDirectoryReadRequest, ResourcesDirectoryReadResult> {
  const logger = scope.logger.child('resources-directory-read-request-handler');

  return {
    requestSchema: ResourcesDirectoryReadRequestSchema,
    responseSchema: ResourcesDirectoryReadResultSchema,
    handler: async (request: ResourcesDirectoryReadRequest, ctx) => {
      logger.verbose(`resources/directory/read: ${requestTextForLog(request.params.uri)}`);
      try {
        return await scope.runFlowForOutput('resources:read-directory', {
          request,
          ctx: withMcpSurface(scope, ctx ?? {}),
        });
      } catch (error) {
        throw protocolErrorOf(error, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
