import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import {
  SkillsGetRequestSchema,
  SkillsGetResultSchema,
  type SkillsGetRequest,
  type SkillsGetResult,
} from './skills-mcp.types';

/** MCP handler for `skills/get` (SEP-2640): runs the `skills:get` flow. */
export default function skillsGetRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<SkillsGetRequest, SkillsGetResult> {
  const logger = scope.logger.child('skills-get-request-handler');

  return {
    requestSchema: SkillsGetRequestSchema,
    responseSchema: SkillsGetResultSchema,
    handler: async (request: SkillsGetRequest, ctx) => {
      logger.verbose(`skills/get: ${requestTextForLog(request.params.uri)}`);
      try {
        return await scope.runFlowForOutput('skills:get', { request, ctx: withMcpSurface(scope, ctx ?? {}) });
      } catch (error) {
        throw protocolErrorOf(error, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
