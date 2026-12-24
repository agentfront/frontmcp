/**
 * A name reaches one tool, the same one through every CodeCall tool as through `tools/call`: the tool with that exact
 * name before one with its other hyphen/underscore spelling, and the tool of the app its full name `<app>.<name>`
 * names. Search, describe and `getTool` give each tool the name a call reaches it by.
 */
import 'reflect-metadata';

import {
  App,
  buildManifest,
  connect,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  ToolHook,
  type CallToolResult,
  type FlowCtxOf,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import { toolsWithheldByAuthorities } from '../security/codecall-discovery-authorities';

type Client = Awaited<ReturnType<typeof connect>>;
type ServerConfig = Parameters<typeof connect>[0];

const clients: Client[] = [];

function toolOf(appId: string, name: string, description: string, extra: Record<string, unknown> = {}) {
  @Tool({ name, description, inputSchema: {}, annotations: { readOnlyHint: true }, ...extra })
  class AnyTool extends ToolContext {
    async execute() {
      return { ranBy: appId, ran: name };
    }
  }
  return AnyTool;
}

function appOf(id: string, tools: unknown[], plugins: unknown[] = []) {
  @App({ id, name: id, tools, plugins } as never)
  class AnyApp {}
  return AnyApp;
}

function serverOf(apps: unknown[], extra: Record<string, unknown> = {}): ServerConfig {
  return {
    info: { name: 'codecall-tool-names', version: '1.0.0' },
    apps,
    plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
    logging: { level: LogLevel.Off },
    ...extra,
  } as unknown as ServerConfig;
}

async function clientOf(config: ServerConfig): Promise<Client> {
  const client = await connect(config);
  clients.push(client);
  return client;
}

async function call<T>(client: Client, tool: string, args: Record<string, unknown>): Promise<T> {
  const result = (await client.callTool(tool, args)) as CallToolResult;
  if (result.structuredContent) return result.structuredContent as T;
  const [first] = result.content;
  return JSON.parse(first.type === 'text' ? first.text : 'null') as T;
}

interface Described {
  tools: Array<{ name: string; description: string; usageExamples: Array<{ code: string }> }>;
  notFound?: string[];
}

const describeTools = (client: Client, ...toolNames: string[]) =>
  call<Described>(client, 'codecall.describe', { toolNames });

const runScript = async (client: Client, script: string) =>
  (await call<{ result?: unknown }>(client, 'codecall.execute', { script })).result;

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe('CodeCall: the tool a name reaches', () => {
  const dashed = toolOf('ops', 'daily-report', 'Reads the daily report');
  const underscored = toolOf('ops', 'daily_report', 'Reads the daily report of the archive');

  it.each([
    ['daily-report', [dashed, underscored]],
    ['daily_report', [dashed, underscored]],
    ['daily-report', [underscored, dashed]],
    ['daily_report', [underscored, dashed]],
  ])('is the one with the exact name %s, in either order of registration', async (name, tools) => {
    const client = await clientOf(serverOf([appOf('ops', tools)]));

    const described = await describeTools(client, name);
    const script = `return [getTool('${name}').name, (await callTool('${name}', {})).ran];`;

    expect(described.tools.map((tool) => tool.name)).toEqual([name]);
    expect(await runScript(client, script)).toEqual([name, name]);
    expect(await call(client, 'codecall.invoke', { tool: name, input: {} })).toEqual({ ranBy: 'ops', ran: name });
  });

  it('is the one of the other spelling when no tool has the exact name', async () => {
    const client = await clientOf(serverOf([appOf('ops', [dashed])]));

    expect((await describeTools(client, 'daily_report')).tools.map((tool) => tool.name)).toEqual(['daily-report']);
    expect(await runScript(client, "return (await callTool('daily_report', {})).ran;")).toBe('daily-report');
  });

  it('is named by its own name in the request its hooks read', async () => {
    const requested: string[] = [];
    @Plugin({ name: 'watch-names' })
    class WatchNamesPlugin {
      @ToolHook.Will('execute')
      async onExecute(flow: { rawInput?: { request?: { params?: { name: string } } }; state: { tool?: unknown } }) {
        const name = flow.rawInput?.request?.params?.name ?? '';
        if (!name.startsWith('codecall.')) requested.push(name);
      }
    }
    const client = await clientOf(serverOf([appOf('ops', [dashed], [WatchNamesPlugin])]));

    await runScript(client, "return (await callTool('daily_report', {})).ran;");
    await call(client, 'codecall.invoke', { tool: 'daily_report', input: {} });

    expect(requested).toEqual(['daily-report', 'daily-report']);
  });

  it("is not switched by a hook, which switches a client's own call", async () => {
    @Plugin({ name: 'weekly-instead' })
    class WeeklyInsteadPlugin {
      @ToolHook.Will('findTool')
      async useWeekly({ state }: FlowCtxOf<'tools:call-tool'>) {
        if (state.input?.name === 'daily_report') state.set('input', { ...state.input, name: 'weekly_report' });
      }
    }
    const listed = { codecall: { visibleInListTools: true } };
    const daily = toolOf('ops', 'daily_report', 'Reads the daily report', listed);
    const weekly = toolOf('ops', 'weekly_report', 'Reads the weekly report', listed);
    const client = await clientOf(serverOf([appOf('ops', [daily, weekly], [WeeklyInsteadPlugin])]));
    const script = `
      const answer = await callTool('daily_report', {}, { throwOnError: false });
      return [answer.success, (await callTool('weekly_report', {})).ran];`;

    expect(await call(client, 'daily_report', {})).toEqual({ ranBy: 'ops', ran: 'weekly_report' });
    expect(await runScript(client, script)).toEqual([false, 'weekly_report']);
    expect(await client.callTool('codecall.invoke', { tool: 'daily_report', input: {} })).toMatchObject({
      content: [{ text: expect.stringMatching(/^Tool "daily_report" is not available\./) }],
      isError: true,
    });
  });
});

describe('CodeCall: two apps with a tool of one name', () => {
  const apps = [
    appOf('billing', [toolOf('billing', 'summary', 'Summary of the open invoices')]),
    appOf('support', [toolOf('support', 'summary', 'Summary of the open tickets')]),
  ];

  it('search finds both, each under the name that reaches it', async () => {
    const client = await clientOf(serverOf(apps));

    const found = await call<{ tools: Array<{ name: string; appId?: string; description: string }> }>(
      client,
      'codecall.search',
      { queries: ['open invoices', 'open tickets'], minRelevanceScore: 0 },
    );

    expect(found.tools.map(({ name, appId, description }) => [name, appId, description]).sort()).toEqual([
      ['summary', 'billing', 'Summary of the open invoices'],
      ['support.summary', 'support', 'Summary of the open tickets'],
    ]);
  });

  it('describe, getTool and a call agree on the tool of each name', async () => {
    const client = await clientOf(serverOf(apps));

    const described = await describeTools(client, 'summary', 'billing.summary', 'support.summary');
    const names = ['summary', 'support.summary'];
    const script = names.map((name) => `[getTool('${name}').name, (await callTool('${name}', {})).ranBy]`).join(', ');

    expect(described.tools.map(({ name, description }) => [name, description])).toEqual([
      ['summary', 'Summary of the open invoices'],
      ['summary', 'Summary of the open invoices'],
      ['support.summary', 'Summary of the open tickets'],
    ]);
    expect(described.tools[2].usageExamples[0].code).toContain("callTool('support.summary'");
    expect(await runScript(client, `return [${script}];`)).toEqual([
      ['summary', 'billing'],
      ['support.summary', 'support'],
    ]);
    expect(await call(client, 'codecall.invoke', { tool: 'support.summary', input: {} })).toEqual({
      ranBy: 'support',
      ran: 'summary',
    });
  });
});

describe('CodeCall: two apps with a tool of one name, one of them left out', () => {
  const isOff = { enabled: { get: () => false, subscribe: () => () => undefined } };
  const openInvoices = 'Summary of the open invoices';
  const billing = (extra = {}) => appOf('billing', [toolOf('billing', 'summary', openInvoices, extra)]);
  const support = (extra = {}) =>
    appOf('support', [toolOf('support', 'summary', 'Summary of the open tickets', extra)]);

  it('the other keeps its name when its app comes first', async () => {
    const client = await clientOf(serverOf([billing(), support(isOff)]));

    const described = await describeTools(client, 'summary', 'support.summary');

    expect(described.tools.map((tool) => tool.description)).toEqual([openInvoices]);
    expect(described.notFound).toEqual(['support.summary']);
    expect(await runScript(client, "return getTool('summary').description;")).toBe(openInvoices);
    const found = await call<{ tools: Array<{ name: string }> }>(client, 'codecall.search', {
      queries: ['open invoices'],
      minRelevanceScore: 0,
    });
    expect(found.tools.map((tool) => tool.name)).toEqual(['summary']);
  });

  it('a tool the caller may not discover is left out by the name that reaches it, not by a shared one', async () => {
    const entry = (owner: string, allow: boolean) => ({
      name: 'summary',
      fullName: `${owner}.summary`,
      metadata: { authorities: { allow } },
    });
    const withheldOf = (entries: Array<ReturnType<typeof entry>>) =>
      toolsWithheldByAuthorities(
        {
          tools: { getTools: () => entries },
          authoritiesEngine: { evaluate: async ({ allow }: { allow: boolean }) => ({ granted: allow }) },
          authoritiesContextBuilder: { build: (authInfo: unknown) => authInfo },
        },
        {},
      );

    expect([...(await withheldOf([entry('billing', true), entry('support', false)]))]).toEqual(['support.summary']);
    expect([...(await withheldOf([entry('billing', false), entry('support', true)]))]).toEqual([
      'summary',
      'billing.summary',
    ]);
  });
});

describe('CodeCall: the tools a caller is offered', () => {
  it('are the methods of a namespace in their scripts', async () => {
    const tools = [
      toolOf('ops', 'reports.read', 'Reads a report'),
      toolOf('ops', 'reports.publish', 'Publishes a report', { enabled: false }),
      toolOf('ops', 'reports.annotate', 'Annotates a report', { availableWhen: { surface: ['agent'] } }),
    ];
    const client = await clientOf(serverOf([appOf('ops', tools)]));

    expect(await runScript(client, 'return Object.keys(reports);')).toEqual(['read']);
    expect(await runScript(client, 'return (await reports.read({})).ran;')).toBe('reports.read');
  });

  it('leave out one their authorities hide: CodeCall answers for it as for no such tool', async () => {
    const authorities = 'auditor';
    const client = await clientOf(
      serverOf([appOf('ops', [toolOf('ops', 'ledger', 'Reads the ledger', { authorities })])], {
        authorities: {
          claimsMapping: { roles: 'roles' },
          profiles: { auditor: { roles: { any: ['auditor'] } } },
        },
      }),
    );
    const script = "return (await callTool('ledger', {}, { throwOnError: false })).error.code;";

    expect(await client.callTool('codecall.invoke', { tool: 'ledger', input: {} })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^Tool "ledger" is not available\./) }],
    });
    expect(await runScript(client, script)).toBe('ACCESS_DENIED');
  });
});

describe('CodeCall: a tool of a lazy app', () => {
  it('runs on its first call, which loads the app', async () => {
    const VaultApp = appOf('vault', [toolOf('vault', 'list_secrets', 'Lists the names of the secrets')]);
    const lazy = async () => ({ VaultApp });
    const apps = [{ id: 'vault', name: 'vault', lazy }];
    const manifest = await buildManifest(serverOf(apps) as Parameters<typeof buildManifest>[0]);

    for (const way of ['codecall.execute', 'codecall.invoke']) {
      const client = await clientOf(serverOf(apps, { manifest }));
      const answer =
        way === 'codecall.execute'
          ? await runScript(client, "return await callTool('list_secrets', {});")
          : await call(client, way, { tool: 'list_secrets', input: {} });
      expect([way, answer]).toEqual([way, { ranBy: 'vault', ran: 'list_secrets' }]);
    }
  });
});
