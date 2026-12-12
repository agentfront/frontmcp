import { type PartitionKeyContext } from '@frontmcp/guard';

import {
  countPublicAccessCall,
  enforcePublicAccess,
  publicAccessFor,
  publicAccessMatcher,
  publicResourceEntry,
  type PublicAccessScope,
} from '../auth/public-access.utils';
import type { ResourceEntry, ScopeEntry } from '../common';
import { lookupTool } from '../common/utils/tool-lookup.utils';
import { PublicAccessDeniedError } from '../errors';
import { SKILL_URI_SCHEME } from '../skill/sep-2640/sep-2640.constants';

/** What the resource checks read of a call's context. */
interface ResourceCallContext {
  authInfo?: unknown;
  /** A call an agent's own scope makes for its model: the caller's call to the agent was checked. */
  agentPrivateCall?: boolean;
}

/**
 * Whether a resource the listings show is one `publicAccess` lets this caller see: every resource for a signed-in
 * caller or a server without `publicAccess`, and for an anonymous caller the ones `publicAccess.resources` lists. A
 * skill's `SKILL.md` is left to the skills listing rules, as reading it is.
 */
export async function publicResourceFilter(
  scope: Pick<ScopeEntry, 'auth'> & PublicAccessScope,
  ctx: ResourceCallContext | undefined,
): Promise<((resource: ResourceEntry) => boolean) | undefined> {
  const publicAccess = publicAccessFor(scope.auth?.options, ctx?.authInfo);
  if (!publicAccess || ctx?.agentPrivateCall === true) return undefined;
  const isListed = await publicAccessMatcher(scope, publicAccess, 'resources');
  return (resource) =>
    isSkillUri(resource.isTemplate ? resource.uriTemplate : resource.uri) || isListed(publicResourceEntry(resource));
}

/**
 * Refuses an anonymous caller a resource `publicAccess.resources` does not list, as `tools/call` refuses a tool, and
 * counts the read against `publicAccess.rateLimit` unless `count` is false. A tool's widget (`ui://`) follows its
 * tool's place in `publicAccess.tools`; a `skill://` file follows the skills rules and is only counted.
 */
export async function enforceResourcePublicAccess(
  scope: ScopeEntry,
  read: {
    uri: string;
    resource: ResourceEntry | undefined;
    ctx: ResourceCallContext | undefined;
    partition: PartitionKeyContext | undefined;
    count?: boolean;
  },
): Promise<void> {
  const { uri, resource, ctx, partition } = read;
  const publicAccess = publicAccessFor(scope.auth?.options, ctx?.authInfo);
  if (!publicAccess || ctx?.agentPrivateCall === true) return;
  const count = read.count !== false;
  const guard = scope.publicAccessGuard;

  if (isSkillUri(uri) && scope.skills?.servesSkills?.() === true) {
    if (count) await countPublicAccessCall(publicAccess, guard, partition);
    return;
  }

  if (!resource) {
    const toolName = scope.toolUI?.widgetToolName(uri);
    if (toolName === undefined) return;
    const tool = lookupTool(scope, toolName);
    if (!(await publicAccessMatcher(scope, publicAccess, 'tools'))(tool ?? { name: toolName })) {
      throw new PublicAccessDeniedError('resource', uri);
    }
    if (count) await countPublicAccessCall(publicAccess, guard, partition);
    return;
  }

  await enforcePublicAccess(
    publicAccess,
    { kind: 'resource', ...publicResourceEntry(resource), label: uri },
    scope,
    partition,
    { count },
  );
}

function isSkillUri(uri: string | undefined): boolean {
  return typeof uri === 'string' && uri.startsWith(SKILL_URI_SCHEME);
}
