/**
 * Discovery and execution must judge a tool by the same subject (GHSA-6w3j-82v5-6qrr).
 *
 * An entry registered in app `crm` as `admin:deleteUser` carries the qualified name
 * `crm:admin:deleteUser`. Search handed `includeTools` the bare name while execution handed it the
 * qualified one, so the documented filter `!tool.name.startsWith('admin:')` hid the tool from search
 * and let `callTool` run it.
 */
import type { ScopeEntry, ToolEntry } from '@frontmcp/sdk';

import type { CodeCallToolMetadata, IncludeToolsFilterToolInfo } from '../codecall.types';
import {
  callNamesOf,
  checkCodeCallToolAccess,
  checkDirectCallPolicy,
  codeCallAppIdOf,
  isJudgedTool,
  judgeEachCallOnce,
  resolveCodeCallTool,
  toCodeCallPolicyTool,
} from '../security/codecall-tool-policy';
import { ToolSearchService } from '../services/tool-search.service';

interface EntryOptions {
  appId?: string;
  description?: string;
  tags?: string[];
  codecall?: CodeCallToolMetadata;
  visibility?: 'public' | 'hidden' | 'internal';
  annotations?: Record<string, boolean>;
  surface?: string[];
}

function appEntry(name: string, options: EntryOptions = {}) {
  const ownerId = options.appId ?? 'crm';
  return {
    name,
    fullName: `${ownerId}:${name}`,
    owner: { kind: 'app', id: ownerId },
    metadata: {
      name,
      description: options.description ?? `Runs ${name}`,
      tags: options.tags,
      codecall: options.codecall,
      visibility: options.visibility,
      ...(options.annotations ? { annotations: options.annotations } : {}),
      ...(options.surface ? { availableWhen: { surface: options.surface } } : {}),
    },
  };
}

type AppEntry = ReturnType<typeof appEntry>;

function scopeWith(entries: AppEntry[]): ScopeEntry {
  const tools = {
    getTools: () => entries,
    subscribe: (_options: unknown, listener: (event: { snapshot: AppEntry[] }) => void) => {
      listener({ snapshot: entries });
      return () => undefined;
    },
  };
  return { tools } as unknown as ScopeEntry;
}

function configReader(values: Record<string, unknown>) {
  return { get: (key: string) => values[key] };
}

async function indexedToolNames(
  entries: AppEntry[],
  includeTools?: (info: IncludeToolsFilterToolInfo) => boolean,
): Promise<string[]> {
  const service = new ToolSearchService({ strategy: 'tfidf', includeTools }, scopeWith(entries));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const names = service.getAllToolNames();
  service.dispose();
  return names;
}

const excludeAdminTools = (tool: IncludeToolsFilterToolInfo) => !tool.name.startsWith('admin:');

describe('CodeCall tool policy subject (GHSA-6w3j-82v5-6qrr)', () => {
  it('hands includeTools the identical object in search indexing and in execution', async () => {
    const entry = appEntry('admin:deleteUser', { tags: ['users'], codecall: { source: 'inline' } });
    const includeTools = jest.fn((_info: IncludeToolsFilterToolInfo) => true);

    await indexedToolNames([entry], includeTools);
    checkCodeCallToolAccess(scopeWith([entry]), configReader({ includeTools }), 'admin:deleteUser');

    const [searchInfo, executionInfo] = includeTools.mock.calls.map(([info]) => info);
    expect(executionInfo).toEqual(searchInfo);
    expect(searchInfo).toEqual({
      name: 'admin:deleteUser',
      fullName: 'crm:admin:deleteUser',
      appId: 'crm',
      source: 'inline',
      description: 'Runs admin:deleteUser',
      tags: ['users'],
      annotations: undefined,
      metadata: expect.objectContaining({ name: 'admin:deleteUser', tags: ['users'], codecall: { source: 'inline' } }),
    });
  });

  it('hands includeTools the tool annotations, top level and under metadata, read-only', () => {
    const entry = appEntry('admin:deleteUser', { annotations: { destructiveHint: true } });
    const includeTools = jest.fn((info: IncludeToolsFilterToolInfo) => !info.metadata?.annotations?.destructiveHint);

    const access = checkCodeCallToolAccess(scopeWith([entry]), configReader({ includeTools }), 'admin:deleteUser');

    expect(access.allowed).toBe(false);
    const [info] = includeTools.mock.calls[0];
    expect(info.annotations).toEqual({ destructiveHint: true });
    expect(info.metadata?.annotations).toEqual({ destructiveHint: true });
    expect(Object.isFrozen(info.metadata)).toBe(true);
    expect(Object.isFrozen(info.annotations)).toBe(true);
  });

  it('does not let a filter change the nested metadata or tags the next decision reads', () => {
    const entry = appEntry('users:list', {
      tags: ['users'],
      codecall: { enabledInCodeCall: true, tags: ['crm'] },
      annotations: { destructiveHint: false },
    });
    const tamper = (info: IncludeToolsFilterToolInfo): boolean => {
      const attempts = [
        () => ((info.metadata?.codecall as { enabledInCodeCall?: boolean }).enabledInCodeCall = false),
        () => (info.metadata?.tags as string[]).push('admin'),
        () => (info.tags as string[]).push('admin'),
        () => ((info.metadata?.annotations as { destructiveHint?: boolean }).destructiveHint = true),
      ];
      for (const attempt of attempts) {
        try {
          attempt();
        } catch {
          // frozen: the attempt is refused
        }
      }
      return true;
    };

    checkCodeCallToolAccess(scopeWith([entry]), configReader({ includeTools: tamper }), 'users:list');

    expect(entry.metadata.codecall).toEqual({ enabledInCodeCall: true, tags: ['crm'] });
    expect(entry.metadata.tags).toEqual(['users']);
    expect(entry.metadata.annotations).toEqual({ destructiveHint: false });
  });

  it('hands filters metadata holding functions and cyclic values without throwing', () => {
    const entry = appEntry('users:list');
    const cyclic: Record<string, unknown> = { kind: 'cyclic' };
    cyclic['self'] = cyclic;
    const render = () => '<div />';
    Object.assign(entry.metadata, { ui: { render }, extra: cyclic });
    const includeTools = jest.fn((_info: IncludeToolsFilterToolInfo) => true);

    const access = checkCodeCallToolAccess(scopeWith([entry]), configReader({ includeTools }), 'users:list');

    expect(access.allowed).toBe(true);
    const [info] = includeTools.mock.calls[0];
    const extra = info.metadata?.['extra'] as Record<string, unknown>;
    expect(extra['self']).toBe(extra);
    expect(Object.isFrozen(extra)).toBe(true);
    expect((info.metadata?.['ui'] as { render: unknown }).render).toBe(render);
  });

  it.each(['admin:deleteUser', 'crm:admin:deleteUser'])(
    'denies execution of a tool includeTools excludes, requested as "%s"',
    (requestedName) => {
      const entries = [appEntry('admin:deleteUser')];

      const access = checkCodeCallToolAccess(
        scopeWith(entries),
        configReader({ includeTools: excludeAdminTools }),
        requestedName,
      );

      expect(access).toEqual({
        allowed: false,
        reason: 'Tool "admin:deleteUser" is excluded by the includeTools filter',
      });
    },
  );

  it('keeps a tool includeTools excludes out of the search index', async () => {
    const names = await indexedToolNames([appEntry('admin:deleteUser'), appEntry('users:list')], excludeAdminTools);

    expect(names).toEqual(['users:list']);
  });

  it.each(['system:wipeConfig', 'internal:dumpState', '__debugDump'])(
    'keeps the default-blocked namespace %s out of the search index',
    async (name) => {
      const names = await indexedToolNames([appEntry(name), appEntry('users:list')]);

      expect(names).toEqual(['users:list']);
    },
  );

  it('blocks a namespace reached through the qualified name, in search and in execution', async () => {
    const entries = [appEntry('wipeConfig', { appId: 'system' }), appEntry('users:list')];

    expect(await indexedToolNames(entries)).toEqual(['users:list']);
    expect(checkCodeCallToolAccess(scopeWith(entries), configReader({}), 'wipeConfig')).toEqual({
      allowed: false,
      reason: 'Tool "system:wipeConfig" is in a namespace CodeCall never calls',
    });
  });

  it.each(['system', 'internal'])(
    'blocks the %s app whose 2.0 full names join with ".", in search and in execution',
    async (appId) => {
      const entries = [
        { ...appEntry('wipeConfig', { appId }), fullName: `${appId}.wipeConfig` },
        appEntry('users:list'),
      ];

      expect(await indexedToolNames(entries)).toEqual(['users:list']);
      expect(checkCodeCallToolAccess(scopeWith(entries), configReader({}), `${appId}.wipeConfig`)).toEqual({
        allowed: false,
        reason: `Tool "${appId}.wipeConfig" is in a namespace CodeCall never calls`,
      });
    },
  );

  it.each(['hidden', 'internal'] as const)(
    'withholds a tool with visibility "%s", in search and in execution',
    async (visibility) => {
      const entries = [appEntry('users:purge', { visibility }), appEntry('users:list')];

      expect(await indexedToolNames(entries)).toEqual(['users:list']);
      expect(checkCodeCallToolAccess(scopeWith(entries), configReader({}), 'users:purge').allowed).toBe(false);
    },
  );

  it('names the app in the tool lineage when an adapter of the app owns the tool', () => {
    const entry = { ...appEntry('purge_accounts'), owner: { kind: 'adapter', id: 'admin-api' } };
    const scope = {
      tools: {
        lineageOf: () => [
          { kind: 'scope', id: 'gateway' },
          { kind: 'app', id: 'admin' },
        ],
      },
    };

    expect(codeCallAppIdOf(scope, entry)).toBe('admin');
    expect(toCodeCallPolicyTool(entry, undefined, scope).appId).toBe('admin');
  });

  it('reports no app for a tool outside every app', () => {
    const entry = { ...appEntry('notes'), owner: { kind: 'plugin', id: 'server-notes' } };
    const scope = { tools: { lineageOf: () => [{ kind: 'scope', id: 'gateway' }] } };

    expect(codeCallAppIdOf(scope, entry)).toBeUndefined();
  });

  it('returns the resolved entry with an allow decision', () => {
    const entry = appEntry('get_report');

    const access = checkCodeCallToolAccess(scopeWith([entry]), configReader({}), 'get-report');

    expect(access).toEqual({ allowed: true, entry, annotations: '{}' });
  });

  it('builds the policy subject from a real ToolEntry shape without a cast', () => {
    const entry: Pick<ToolEntry, 'name' | 'fullName' | 'owner' | 'metadata'> = {
      name: 'users:list',
      fullName: 'crm:users:list',
      owner: { kind: 'app', id: 'crm', ref: class CrmApp {} },
      metadata: { name: 'users:list', inputSchema: {}, visibility: 'hidden' },
    };

    expect(toCodeCallPolicyTool(entry, 'users:list')).toMatchObject({
      name: 'users:list',
      fullName: 'crm:users:list',
      aliases: ['users:list'],
      appId: 'crm',
      hidden: true,
    });
  });
});

describe('A tool for the app page only', () => {
  const pageOnlyOf = (visibility?: unknown) => {
    const entry = appEntry('canvas_answer');
    const metadata = { ...entry.metadata, ...(visibility !== undefined && { _meta: { ui: { visibility } } }) };
    return toCodeCallPolicyTool({ ...entry, metadata }).pageOnly;
  };

  it('is one whose visibility leaves out the model', () => {
    expect([['app'], [], ['model', 'app'], ['model'], undefined].map(pageOnlyOf)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe('The tool a name reaches', () => {
  const dashed = appEntry('daily-report');
  const underscored = appEntry('daily_report');

  it.each([
    ['daily-report', [dashed, underscored], dashed],
    ['daily_report', [dashed, underscored], underscored],
    ['crm:daily_report', [dashed, underscored], underscored],
    ['daily_report', [dashed], dashed],
    ['weekly_report', [dashed, underscored], undefined],
  ])('%s reaches its exact name first, then its other spelling', (name, entries, reached) => {
    expect(resolveCodeCallTool(scopeWith(entries), name)).toBe(reached);
  });

  it('reaches nothing in a scope that has no tools yet', () => {
    expect(resolveCodeCallTool({}, 'daily-report')).toBeUndefined();
    expect(callNamesOf(undefined)(dashed)).toBe('daily-report');
  });

  it('is named by its own name, and by its full name where another tool answers to its own', () => {
    const invoices = appEntry('summary', { appId: 'billing' });
    const tickets = appEntry('summary', { appId: 'support' });
    const nameOf = callNamesOf(scopeWith([invoices, tickets, dashed, underscored]));

    expect([invoices, tickets, dashed, underscored].map(nameOf)).toEqual([
      'summary',
      'support:summary',
      'daily-report',
      'daily_report',
    ]);
  });

  it("is named by its full name when it is a remote app's, found there, and a local tool answers to its own", () => {
    const local = appEntry('summary', { appId: 'billing' });
    const remote = appEntry('summary', { appId: 'support' });
    const alone = appEntry('forecast', { appId: 'support' });
    const app = { isRemote: true, tools: { getTools: () => [remote, alone] } };
    const scope = { ...scopeWith([local]), providers: { getRegistries: () => [{ getApps: () => [app] }] } };

    expect(resolveCodeCallTool(scope, 'support:summary')).toBe(remote);
    expect([local, remote, alone].map(callNamesOf(scope))).toEqual(['summary', 'support:summary', 'forecast']);
  });
});

describe('judgeEachCallOnce', () => {
  const allowed = <T>(entry: T) => ({ allowed: true as const, entry, annotations: '{}' });

  it('answers a call by its place in the run as it did first, and a name without a call anew', () => {
    const entries = [appEntry('first'), appEntry('second'), appEntry('third')];
    const judge = judgeEachCallOnce(() => allowed(entries.shift()));

    const ofCall = judge('summary', 0);

    expect(ofCall).toEqual(allowed(expect.objectContaining({ name: 'first' })));
    expect(judge('summary')).toEqual(allowed(expect.objectContaining({ name: 'second' })));
    expect(judge('summary', 0)).toBe(ofCall);
    expect(judge('summary', 1)).toEqual(allowed(expect.objectContaining({ name: 'third' })));
  });
});

describe('A decision made for one entry of a tool', () => {
  const judged = appEntry('summary', { annotations: { readOnlyHint: true, openWorldHint: false } });
  const access = checkCodeCallToolAccess(scopeWith([judged]), configReader({}), 'summary');
  const holdsFor = (found: AppEntry, options = {}, values: Record<string, unknown> = {}) =>
    access.allowed && isJudgedTool(scopeWith([found]), configReader(values), access, found, options);

  it('holds for that entry until its annotations change', () => {
    const { annotations } = judged.metadata;
    expect(holdsFor(judged)).toBe(true);

    judged.metadata.annotations = { destructiveHint: true };
    expect(holdsFor(judged)).toBe(false);
    judged.metadata.annotations = annotations;
  });

  it('holds for a new entry of the tool, such as one a lazy app loaded, that the policy allows with the same annotations', () => {
    expect(holdsFor(appEntry('summary', { annotations: { openWorldHint: false, readOnlyHint: true } }))).toBe(true);
  });

  it("does not hold for another app's tool, an entry with other annotations, or one the policy or directCalls leaves out", () => {
    const sameAnnotations = { annotations: judged.metadata.annotations };
    const optedOut = appEntry('summary', { ...sameAnnotations, codecall: { enabledInCodeCall: false } });
    const directCalls = { enabled: true, allowedTools: ['other'] };

    expect(holdsFor(appEntry('summary', { ...sameAnnotations, appId: 'support' }))).toBe(false);
    expect(holdsFor(appEntry('summary'))).toBe(false);
    expect(holdsFor(optedOut)).toBe(false);
    expect(holdsFor(appEntry('summary', sameAnnotations), { directCall: true }, { directCalls })).toBe(false);
  });

  it("does not hold for a new entry the caller's surface is not offered", () => {
    const forAgents = appEntry('summary', { annotations: judged.metadata.annotations, surface: ['agent'] });

    expect(holdsFor(forAgents, { surface: 'mcp' })).toBe(false);
    expect(holdsFor(forAgents, { surface: 'agent' })).toBe(true);
  });
});

describe('CodeCall directCalls.allowedTools matching (GHSA-6w3j-82v5-6qrr)', () => {
  const usersList = () => toCodeCallPolicyTool(appEntry('users:list'));

  it.each([['users:list'], ['crm:users:list']])('allows a tool listed as "%s"', (listedName) => {
    expect(checkDirectCallPolicy(usersList(), { enabled: true, allowedTools: [listedName] })).toEqual({
      allowed: true,
    });
  });

  it('denies a tool that is not listed', () => {
    expect(checkDirectCallPolicy(usersList(), { enabled: true, allowedTools: ['users:get'] }).allowed).toBe(false);
  });

  it('never allows through the name the caller asked for, only through the entry’s own names', () => {
    const resolvedByAlias = toCodeCallPolicyTool(appEntry('get_report'), 'get-report');

    expect(checkDirectCallPolicy(resolvedByAlias, { enabled: true, allowedTools: ['get-report'] }).allowed).toBe(false);
  });

  it('hands directCalls.filter the same bare name includeTools receives', () => {
    const filter = jest.fn(() => true);

    checkDirectCallPolicy(usersList(), { enabled: true, filter });

    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ name: 'users:list', appId: 'crm' }));
  });
});
