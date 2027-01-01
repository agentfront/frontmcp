import { internalZ as z } from '@frontmcp/lazy-zod';

import { requestTextForLog } from '../../logger/request-text';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import {
  SKILLS_LOAD_METHOD,
  SkillsLoadRequestSchema,
  SkillsLoadResultSchema,
  type SkillsLoadRequest,
  type SkillsLoadResult,
} from './skills-mcp.types';
import { warnOldSkillMethod } from './skills-old-methods';

/**
 * MCP handler for frontmcp/skills/load custom method: runs the `skills:load` flow.
 *
 * Allows MCP clients to load skills by ID with full content.
 */
export default function skillsLoadRequestHandler(
  { scope }: McpHandlerOptions,
  method: SkillsLoadRequest['method'] = SKILLS_LOAD_METHOD,
): McpHandler<SkillsLoadRequest, SkillsLoadResult> {
  const logger = scope.logger.child('skills-load-request-handler');

  return {
    requestSchema: SkillsLoadRequestSchema.extend({ method: z.literal(method) }),
    responseSchema: SkillsLoadResultSchema,
    handler: async (request: SkillsLoadRequest, ctx) => {
      if (method !== SKILLS_LOAD_METHOD) warnOldSkillMethod(logger, method);
      logger.verbose(`frontmcp/skills/load: [${requestTextForLog(request.params.skillIds.join(', '))}]`);
      try {
        // A denied skill keeps its MCP code (AuthorityDeniedError: -32003), as a denied tools/call does
        return await scope.runFlowForOutput('skills:load', { request, ctx: withMcpSurface(scope, ctx) });
      } catch (error) {
        throw protocolErrorOf(error, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
