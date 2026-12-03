import { PublicMcpError } from '../../errors';
import type { SkillsExtensionEntry } from '../../skill/sep-2640/sep-2640.skill-entry';
import { filterSkillsByAuthorities } from '../../skill/skill-authorities.helper';
import { assertSkillCatalogLoaded } from '../../skill/skill-catalog-source';
import { isSkillServable } from '../../skill/skill-filter.helper';
import { toSdkMcpError } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import { skillSummaryOf } from './skills-list-request.handler';
import {
  SkillsGetRequestSchema,
  SkillsGetResultSchema,
  type SkillsGetRequest,
  type SkillsGetResult,
} from './skills-mcp.types';

/**
 * MCP handler for `skills/get` (SEP-2640): one skill's entry by its `SKILL.md` URI, listed or hidden
 * from discovery, with the fields its `skills/list` entry has. A URI that serves no skill the caller may
 * see answers invalid params (-32602).
 */
export default function skillsGetRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<SkillsGetRequest, SkillsGetResult> {
  const logger = scope.logger.child('skills-get-request-handler');

  const notServed = (uri: string) => new PublicMcpError(`No skill is served at ${uri}`, 'INVALID_PARAMS', 400);

  /** The entry of the skill served at `uri` that this caller may see, as its listing entry has it. */
  const findEntry = async (uri: string, ctx: object | undefined): Promise<SkillsGetResult['skill'] | undefined> => {
    const [{ canonicalUri, findSkillBySkillMdUri, providerSkillEntry, registeredSkillEntry }, { parseSkillUri }] =
      await Promise.all([
        import('../../skill/sep-2640/sep-2640.skill-entry.js'),
        import('../../skill/sep-2640/sep-2640.uri.js'),
      ]);
    const authInfo = (ctx as { authInfo?: unknown } | undefined)?.authInfo;
    const registry = scope.skills;
    const skill = findSkillBySkillMdUri(scope, uri);
    if (skill && registry) {
      const [authorized] = await filterSkillsByAuthorities(scope, [skill], (authInfo ?? {}) as Record<string, unknown>);
      if (!authorized || !(await isSkillServable(scope, skill, withMcpSurface(scope, ctx ?? {})))) return undefined;
      const entry = await registeredSkillEntry(scope, skill, authInfo);
      return entry && { ...skillSummaryOf(registry, skill.metadata), ...entry };
    }
    const name = parseSkillUri(uri)?.skillName;
    const entry: SkillsExtensionEntry | undefined = name
      ? await providerSkillEntry(scope, name, authInfo, withMcpSurface(scope, ctx ?? {}))
      : undefined;
    return entry && canonicalUri(entry.uri) === canonicalUri(uri) ? entry : undefined;
  };

  return {
    requestSchema: SkillsGetRequestSchema,
    responseSchema: SkillsGetResultSchema,
    handler: async (request: SkillsGetRequest, ctx) => {
      const { uri } = request.params;
      logger.verbose(`skills/get: ${uri}`);
      try {
        await assertSkillCatalogLoaded(scope);
        const skill = await findEntry(uri, ctx);
        if (!skill) throw notServed(uri);
        return { skill };
      } catch (error) {
        throw toSdkMcpError(error);
      }
    },
  };
}
