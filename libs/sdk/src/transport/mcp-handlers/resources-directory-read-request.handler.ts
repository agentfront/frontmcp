import { PublicMcpError } from '../../errors';
import { assertSkillCatalogLoaded } from '../../skill/skill-catalog-source';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import { decodeOffsetCursor, encodeOffsetCursor } from './skills-cursor';
import {
  ResourcesDirectoryReadRequestSchema,
  ResourcesDirectoryReadResultSchema,
  type ResourcesDirectoryReadRequest,
  type ResourcesDirectoryReadResult,
} from './skills-mcp.types';

/** The most children one page of a directory read lists. */
const DIRECTORY_PAGE_SIZE = 100;

/**
 * MCP handler for `resources/directory/read` (SEP-2640): the direct children of a directory inside a
 * skill the caller may see, its root included. A URI that is not such a directory answers invalid
 * params (-32602).
 */
export default function resourcesDirectoryReadRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<ResourcesDirectoryReadRequest, ResourcesDirectoryReadResult> {
  const logger = scope.logger.child('resources-directory-read-request-handler');

  return {
    requestSchema: ResourcesDirectoryReadRequestSchema,
    responseSchema: ResourcesDirectoryReadResultSchema,
    handler: async (request: ResourcesDirectoryReadRequest, ctx) => {
      const { uri, cursor } = request.params;
      logger.verbose(`resources/directory/read: ${uri}`);
      try {
        await assertSkillCatalogLoaded(scope);
        const start = cursor === undefined ? 0 : decodeOffsetCursor(cursor);
        const { findSkillDirectory, isSkillShownTo, readSkillDirectory } = await import(
          '../../skill/sep-2640/sep-2640.skill-entry.js'
        );
        const authInfo = ctx?.authInfo;
        const directory = findSkillDirectory(scope, uri);
        const shown =
          directory !== undefined &&
          (await isSkillShownTo(scope, directory.skill, authInfo, withMcpSurface(scope, ctx ?? {})));
        const children = shown ? await readSkillDirectory(scope, directory.skill, directory.path, authInfo) : undefined;
        if (!children) throw new PublicMcpError(`${uri} is not a directory resource`, 'INVALID_PARAMS', 400);
        const end = Math.min(children.length, start + DIRECTORY_PAGE_SIZE);
        return {
          resources: children.slice(start, end),
          ...(end < children.length && { nextCursor: encodeOffsetCursor(end) }),
        };
      } catch (error) {
        throw protocolErrorOf(error, answerContextOf(request.method, ctx, { logger }));
      }
    },
  };
}
