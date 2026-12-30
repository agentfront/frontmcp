import type { PublicAccessConfig } from '@frontmcp/auth';
import type { AuthInfo } from '@frontmcp/protocol';

import { assertAppGranted, coversAllEntries, isIncrementalAuthEnabled } from '../auth/authorized-apps.utils';
import {
  enforcePublicAccess,
  publicAccessFor,
  publicAccessMatcher,
  publicResourceNames,
} from '../auth/public-access.utils';
import type { ResourceEntry, ScopeEntry } from '../common';
import { buildPartitionContext } from '../common/utils/guard.utils';
import type { FrontMcpContext } from '../context/frontmcp-context';
import { isUIResourceUri } from '../tool/ui/ui-shared';
import { findServedWidget, isRemotePage } from '../tool/ui/widget-access';
import { appOwnerIdOf } from '../utils/lineage.utils';

/** The caller of a flow, as its `ctx` has it. */
interface Caller {
  authInfo?: Partial<AuthInfo>;
  /** An agent's model that reads the agent's own entries: the caller's call to the agent was checked */
  agentPrivateCall?: boolean;
}

const isSkillUri = (uri: string | undefined): boolean => uri?.toLowerCase().startsWith('skill:') === true;

/** What an anonymous caller may see of a list of resources or templates: `undefined` where nothing is left out. */
export async function publicResourceFilter(
  scope: ScopeEntry,
  ctx: unknown,
): Promise<((resource: ResourceEntry) => boolean) | undefined> {
  const { authInfo, agentPrivateCall } = (ctx ?? {}) as Caller;
  const publicAccess = publicAccessFor(scope.auth?.options, authInfo);
  if (publicAccess?.resources === undefined || agentPrivateCall) return undefined;
  const isListed = await publicAccessMatcher(scope, publicAccess, 'resources');
  return (resource) => isSkillUri(resource.uri ?? resource.uriTemplate) || isListed(publicResourceNames(resource));
}

/**
 * Refuses an anonymous caller a resource that `publicAccess.resources` does not list, and counts a read against its rate
 * limit. A widget is as public as its tool, and the files of a skill follow the rules of skills. Without `resources`,
 * nothing is checked.
 */
export async function enforceResourcePublicAccess(
  scope: ScopeEntry,
  { uri, resource, ctx, context }: { uri: string; resource?: ResourceEntry; ctx: unknown; context?: FrontMcpContext },
): Promise<void> {
  const { authInfo, agentPrivateCall } = (ctx ?? {}) as Caller;
  const publicAccess = publicAccessFor(scope.auth?.options, authInfo);
  if (publicAccess?.resources === undefined || agentPrivateCall || isSkillUri(uri)) return;
  const partition = buildPartitionContext(context);
  if (isUIResourceUri(uri) && scope.toolUI?.holdsWidgetUri(uri) && !isRemotePage(scope, uri)) {
    const widget = await findServedWidget(scope, uri, ctx, context);
    const { name = uri, fullName } = widget?.tool ?? {};
    return enforcePublicAccess(publicAccess, { kind: 'tool', name, fullName }, scope, partition);
  }
  if (!resource) return;
  await enforcePublicAccess(
    publicAccess,
    { kind: 'resource', label: uri, ...publicResourceNames(resource) },
    scope,
    partition,
  );
}

/** Refuses a caller whose token does not name the app of a resource, where `incrementalAuth.coverAllEntries` is on. */
export function assertResourceAppGranted(scope: ScopeEntry, resource: ResourceEntry | undefined, ctx: unknown): void {
  const { authInfo, agentPrivateCall } = (ctx ?? {}) as Caller;
  if (!resource || agentPrivateCall) return;
  const appId = appOwnerIdOf(scope.resources.lineageOf(resource) ?? [], resource.owner);
  assertAppGranted(scope, { appId, name: resource.fullName || resource.name }, authInfo);
}

/** One warning at startup for each of the two settings that a server with resources, or prompts, leaves out. */
export function describeUncheckedEntries(scope: ScopeEntry): string[] {
  const options = scope.auth?.options;
  const { publicAccess } = (options ?? {}) as { publicAccess?: PublicAccessConfig };
  const entries = [...scope.resources.getResources(true), ...scope.resources.getResourceTemplates()];
  const resources = entries.filter(
    ({ uri, uriTemplate = '' }) => !isSkillUri(uri ?? uriTemplate) && !isUIResourceUri(uri ?? uriTemplate),
  );
  const warnings: string[] = [];
  const isListed = Array.isArray(publicAccess?.tools) || Array.isArray(publicAccess?.prompts);
  if (isListed && publicAccess?.resources === undefined && resources.length > 0) {
    warnings.push(
      'auth.publicAccess lists tools or prompts and no resources: anonymous callers read every resource of the server. ' +
        "Set publicAccess.resources to a list of URIs, or to 'all' if that is meant.",
    );
  }
  const isOfApp = [
    ...resources.map((entry) => appOwnerIdOf(scope.resources.lineageOf(entry) ?? [], entry.owner)),
    ...scope.prompts.getPrompts(true).map((entry) => appOwnerIdOf(scope.prompts.lineageOf(entry) ?? [], entry.owner)),
  ].some((appId) => appId !== undefined);
  if (isIncrementalAuthEnabled(options) && !coversAllEntries(options) && !isDecided(options) && isOfApp) {
    warnings.push(
      'auth.incrementalAuth asks for the grant of an app before its tools run, not before its resources and prompts are ' +
        'read. Set incrementalAuth.coverAllEntries to true to ask for it there too, or to false if that is meant.',
    );
  }
  return warnings;
}

const isDecided = (options: unknown): boolean =>
  (options as { incrementalAuth?: { coverAllEntries?: boolean } } | undefined)?.incrementalAuth?.coverAllEntries !==
  undefined;
