import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import {
  SkillsListRequestSchema,
  SkillsListResultSchema,
  type SkillsListRequest,
  type SkillsListResult,
} from './skills-mcp.types';

/** MCP handler for `skills/list` (SEP-2640): runs the `skills:list` flow. */
export default function skillsListRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<SkillsListRequest, SkillsListResult> {
  const logger = scope.logger.child('skills-list-request-handler');

  return {
    requestSchema: SkillsListRequestSchema,
    responseSchema: SkillsListResultSchema,
    handler: async (request: SkillsListRequest, ctx) => {
      logger.verbose(`skills/list: cursor=${requestTextForLog(request.params?.cursor)}`);
      try {
        return await scope.runFlowForOutput('skills:list', { request, ctx: withMcpSurface(scope, ctx ?? {}) });
      } catch (error) {
        throw protocolErrorOf(error, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
