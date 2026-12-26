import {
  failureOf,
  getCallSurface,
  PROTOCOL_2026_07_28,
  type CallSurface,
  type FrontMcpContext,
  type ScopeEntry,
  type ToolContext,
  type ToolEntry,
} from '@frontmcp/sdk';
import { namespacedName } from '@frontmcp/utils';

import { ParentScopeToken } from '../dashboard.symbol';
import { scopesWithSameCallers } from './server-scopes';

/** The SDK's published types leave this `@internal` method out, and nothing public tells what a request declared. */
type RequestContext = FrontMcpContext & { getMrtrExchange?(): unknown };

/** The scopes whose listings the caller of a dashboard tool gets, and what those listings are told about the caller. */
function callerOf(tool: ToolContext) {
  const scope = (tool.tryGet(ParentScopeToken) as ScopeEntry | undefined) ?? tool.scope;
  // The exchange of a request on that protocol revision holds what its client declared, such as the files extension
  const mrtrExchange = (tool.tryGetContext() as RequestContext | undefined)?.getMrtrExchange?.();
  return {
    scopes: scopesWithSameCallers(scope),
    // Runs in the caller's own request, so its headers and client count as in a listing the caller asks for. The server
    // makes it, so it is not remembered as the tools the client was last shown.
    ctx: {
      authInfo: tool.authInfo,
      surface: getCallSurface(),
      internalCall: true,
      ...(mrtrExchange ? { mrtrExchange, protocolVersion: PROTOCOL_2026_07_28 } : {}),
    },
  };
}

/** Every page of a listing. A listing that a hook ends with `this.fail(error)` rejects with that error. */
async function allPages<Page extends { nextCursor?: string }>(
  fetchPage: (params: { cursor?: string }) => Promise<Page>,
): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | undefined;
  do {
    try {
      pages.push(await fetchPage(cursor === undefined ? {} : { cursor }));
    } catch (error) {
      throw failureOf(error);
    }
    cursor = pages[pages.length - 1].nextCursor;
  } while (cursor !== undefined);
  return pages;
}

/** The items without those of the same key as an earlier one: an app served at two endpoints is listed at both. */
function withoutRepeats<Item>(items: Item[], keyOf: (item: Item) => string): Item[] {
  const firstOf = new Map<string, Item>();
  for (const item of items) if (!firstOf.has(keyOf(item))) firstOf.set(keyOf(item), item);
  return [...firstOf.values()];
}

/**
 * The tools the server lists to the caller of `tool`, as `tools/list` gives them: hidden tools and tools the caller may
 * not use are left out. Each comes with its full name and the server's entry for it.
 */
export async function toolsListedToCaller(tool: ToolContext) {
  const { scopes, ctx } = callerOf(tool);
  const listings = await Promise.all(
    scopes.map(async (scope) => {
      const pages = await allPages((params) =>
        scope.runFlowForOutput('tools:list-tools', { request: { method: 'tools/list', params }, ctx }),
      );
      const entries = entriesByListedName(scope, ctx.surface);
      return pages.flatMap(({ tools }) =>
        tools.map((listed) => {
          const entry = entries.get(listed.name) ?? answerToolOf(scope, listed.name);
          return { listed, entry, fullName: entry?.fullName ?? listed.name };
        }),
      );
    }),
  );
  return withoutRepeats(listings.flat(), ({ fullName }) => fullName);
}

/**
 * The tools a listing for `surface` can hold, by the name it gives them: their own, or their owner's and their own when
 * another tool offered on that surface shares it.
 */
function entriesByListedName(scope: ScopeEntry, surface: CallSurface | undefined): Map<string, ToolEntry> {
  const offered = withoutRepeats(
    scope.tools.getTools().filter(({ metadata }) => {
      const surfaces = metadata.availableWhen?.surface;
      return surfaces === undefined || surface === undefined || surfaces.includes(surface);
    }),
    ({ owner, fullName }) => JSON.stringify([owner.id, fullName]),
  );
  const ownNameOf = ({ metadata }: ToolEntry) => metadata.id ?? metadata.name;
  const sharing = new Map<string, number>();
  for (const entry of offered) sharing.set(ownNameOf(entry), (sharing.get(ownNameOf(entry)) ?? 0) + 1);
  return new Map(
    offered.map((entry) => {
      const ownName = ownNameOf(entry);
      return [sharing.get(ownName) === 1 ? ownName : namespacedName(entry.owner.id, ownName), entry];
    }),
  );
}

/** The one hidden tool a listing holds, for a client that takes no questions: found by its name, as the server does. */
function answerToolOf(scope: ScopeEntry, listedName: string): ToolEntry | undefined {
  if (listedName !== 'sendElicitationResult') return undefined;
  return scope.tools.getTools(true).find(({ metadata }) => metadata.name === listedName);
}

/** The resources the server lists to the caller of `tool`, as `resources/list` gives them. */
export async function resourcesListedToCaller(tool: ToolContext) {
  const { scopes, ctx } = callerOf(tool);
  const pages = await Promise.all(
    scopes.map((scope) =>
      allPages((params) =>
        scope.runFlowForOutput('resources:list-resources', { request: { method: 'resources/list', params }, ctx }),
      ),
    ),
  );
  return withoutRepeats(
    pages.flat().flatMap(({ resources }) => resources),
    ({ name, uri }) => JSON.stringify([name, uri]),
  );
}

/** The resource templates the server lists to the caller of `tool`, as `resources/templates/list` gives them. */
export async function resourceTemplatesListedToCaller(tool: ToolContext) {
  const { scopes, ctx } = callerOf(tool);
  const pages = await Promise.all(
    scopes.map((scope) =>
      allPages((params) =>
        scope.runFlowForOutput('resources:list-resource-templates', {
          request: { method: 'resources/templates/list', params },
          ctx,
        }),
      ),
    ),
  );
  return withoutRepeats(
    pages.flat().flatMap(({ resourceTemplates }) => resourceTemplates),
    ({ name, uriTemplate }) => JSON.stringify([name, uriTemplate]),
  );
}
