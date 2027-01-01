import { internalZ as z } from '@frontmcp/lazy-zod';

import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import {
  SKILLS_SEARCH_METHOD,
  SkillsSearchRequestSchema,
  SkillsSearchResultSchema,
  type SkillsSearchRequest,
  type SkillsSearchResult,
} from './skills-mcp.types';
import { warnOldSkillMethod } from './skills-old-methods';

/**
 * MCP handler for frontmcp/skills/search custom method: runs the `skills:search` flow.
 *
 * Allows MCP clients to search for skills by query.
 */
export default function skillsSearchRequestHandler(
  { scope }: McpHandlerOptions,
  method: SkillsSearchRequest['method'] = SKILLS_SEARCH_METHOD,
): McpHandler<SkillsSearchRequest, SkillsSearchResult> {
  const logger = scope.logger.child('skills-search-request-handler');

  return {
    requestSchema: SkillsSearchRequestSchema.extend({ method: z.literal(method) }),
    responseSchema: SkillsSearchResultSchema,
    handler: async (request: SkillsSearchRequest, ctx) => {
      if (method !== SKILLS_SEARCH_METHOD) warnOldSkillMethod(logger, method);
      logger.verbose(`frontmcp/skills/search: "${requestTextForLog(request.params.query)}"`);
      try {
        return await scope.runFlowForOutput('skills:search', { request, ctx: withMcpSurface(scope, ctx) });
      } catch (error) {
        throw protocolErrorOf(error, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
