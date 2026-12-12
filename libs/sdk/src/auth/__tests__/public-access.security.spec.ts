/**
 * `publicAccess` and `anonymousScopes` of a public server (#766): an anonymous
 * caller sees and calls only the tools and prompts `publicAccess` lists, within
 * `publicAccess.rateLimit` calls a minute, and holds the `anonymousScopes`.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  Prompt,
  PromptContext,
  Tool,
  ToolContext,
  ToolKind,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { McpClientService } from '../../remote-mcp/mcp-client.service';
import type { McpClientConnection, McpRemoteCapabilities } from '../../remote-mcp/mcp-client.types';
import { type Scope } from '../../scope/scope.instance';
import { skillToolsListedFor } from '../../skill/skill-filter.helper';
import { markTaskRunContext } from '../../task/helpers/task-run-context';
import { ToolInstance } from '../../tool/tool.instance';

@Tool({ name: 'search', inputSchema: {} })
class SearchTool extends ToolContext {
  async execute() {
    return { scopes: this.auth.scopes };
  }
}

@Tool({ name: 'delete_ticket', inputSchema: {} })
class DeleteTicketTool extends ToolContext {
  async execute() {
    return 'deleted';
  }
}

@Prompt({ name: 'summarize', arguments: [] })
class SummarizePrompt extends PromptContext {
  async execute() {
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'summarize' } }] };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [SearchTool, DeleteTicketTool], prompts: [SummarizePrompt] })
class DeskApp {}

const ORIGIN = 'https://desk.example.com';
const servers: TestFetchServer[] = [];

afterAll(async () => {
  await disposeServers(servers);
});

async function serverWith(auth: NonNullable<FrontMcpConfigInput['auth']>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({ info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp], auth });
  servers.push(server);
  return server;
}

/** The JSON-RPC message of a response, whether it came as JSON or as one SSE event. */
async function messageOf(
  response: Response,
): Promise<{ result?: Record<string, unknown>; error?: { message: string } }> {
  const text = await response.text();
  const data = text.trimStart().startsWith('{')
    ? text
    : text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('');
  return JSON.parse(data);
}

async function session(server: TestFetchServer) {
  let id = 0;
  let sessionId = '';
  const send = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await server.handler(
      new Request(`${ORIGIN}/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      }),
    );
    sessionId ||= response.headers.get('mcp-session-id') ?? '';
    return messageOf(response);
  };
  await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'spec', version: '1' },
  });
  return send;
}

describe('publicAccess on a public server', () => {
  it('lists and runs only the tools and prompts it names for an anonymous caller', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: { tools: ['search'], prompts: [] } }));

    const tools = await send('tools/list');
    const prompts = await send('prompts/list');
    const refusedTool = await send('tools/call', { name: 'delete_ticket', arguments: {} });
    const refusedPrompt = await send('prompts/get', { name: 'summarize' });
    const allowed = await send('tools/call', { name: 'search', arguments: {} });

    expect((tools.result?.['tools'] as Array<{ name: string }>).map((tool) => tool.name)).toEqual(['search']);
    expect(prompts.result?.['prompts']).toEqual([]);
    expect(JSON.stringify(refusedTool)).toContain('not available to anonymous callers');
    expect(JSON.stringify(refusedPrompt)).toContain('not available to anonymous callers');
    expect(JSON.stringify(allowed.result)).not.toContain('not available');
  });

  it('refuses an anonymous completion for a prompt it does not name', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: { tools: ['search'], prompts: [] } }));

    const refused = await send('completion/complete', {
      ref: { type: 'ref/prompt', name: 'summarize' },
      argument: { name: 'topic', value: 'b' },
    });

    expect(JSON.stringify(refused)).toContain('not available to anonymous callers');
  });

  it('counts anonymous calls against rateLimit', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: { rateLimit: 2 } }));

    await send('tools/call', { name: 'search', arguments: {} });
    await send('tools/call', { name: 'search', arguments: {} });
    const third = await send('tools/call', { name: 'search', arguments: {} });

    expect(JSON.stringify(third).toLowerCase()).toContain('rate limit');
  });

  it('counts anonymous calls against rateLimit when throttle.enabled is false', async () => {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'public', publicAccess: { rateLimit: 1 } },
      throttle: { enabled: false },
    });
    servers.push(server);
    const send = await session(server);

    await send('tools/call', { name: 'search', arguments: {} });
    const second = await send('tools/call', { name: 'search', arguments: {} });

    expect(JSON.stringify(second).toLowerCase()).toContain('rate limit');
  });

  it('gives anonymous callers the anonymousScopes', async () => {
    const send = await session(await serverWith({ mode: 'public', anonymousScopes: ['tickets:read'] }));

    const result = await send('tools/call', { name: 'search', arguments: {} });

    expect(JSON.stringify(result.result)).toContain('tickets:read');
  });
});

describe('publicAccess.rateLimit and a task-augmented call', () => {
  it('counts the call once, not again when the task runner re-dispatches it (#766)', async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'public', publicAccess: { rateLimit: 1 } },
    });
    const scope = instance.getScopes()[0];
    if (!scope) throw new Error('the server config produced no scope');
    const request = { method: 'tools/call' as const, params: { name: 'search', arguments: {} } };

    await scope.runFlowForOutput('tools:call-tool', { request, ctx: { authInfo: {} } });
    const taskRunContext = { authInfo: {}, taskId: 'task-1' };
    markTaskRunContext(taskRunContext);
    const redispatched = await scope.runFlowForOutput('tools:call-tool', { request, ctx: taskRunContext });

    expect(JSON.stringify(redispatched).toLowerCase()).not.toContain('rate limit');
  });
});

@Tool({ name: 'search', inputSchema: {} })
class BillingSearchTool extends ToolContext {
  async execute() {
    return 'billing results';
  }
}

@Prompt({ name: 'summarize', arguments: [] })
class BillingSummarizePrompt extends PromptContext {
  async execute() {
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'billing summary' } }] };
  }
}

@App({ id: 'billing', name: 'Billing', tools: [BillingSearchTool], prompts: [BillingSummarizePrompt] })
class BillingApp {}

describe('publicAccess with names two apps share', () => {
  it("lists the public app's entries by their qualified names, so the listed names are callable", async () => {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp, BillingApp],
      auth: { mode: 'public', publicAccess: { tools: ['billing.search'], prompts: ['billing.summarize'] } },
    });
    servers.push(server);
    const send = await session(server);

    const toolNames = ((await send('tools/list')).result?.['tools'] as Array<{ name: string }>).map(({ name }) => name);
    const promptNames = ((await send('prompts/list')).result?.['prompts'] as Array<{ name: string }>).map(
      ({ name }) => name,
    );
    const toolCall = await send('tools/call', { name: toolNames[0], arguments: {} });
    const promptGet = await send('prompts/get', { name: promptNames[0] });

    expect(toolNames).toEqual(['billing.search']);
    expect(promptNames).toEqual(['billing.summarize']);
    expect(JSON.stringify(toolCall)).toContain('billing results');
    expect(JSON.stringify(promptGet)).toContain('billing summary');
  });
});

const warnings: string[] = [];

@LogTransport({ name: 'SharedNameNotices', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

async function twoAppServer(publicAccess: { tools: string[]; prompts: string[] }): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp, BillingApp],
    auth: { mode: 'public', publicAccess },
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  });
  servers.push(server);
  return server;
}

const namesOf = (result: Record<string, unknown> | undefined, key: string) =>
  ((result?.[key] ?? []) as Array<{ name: string }>).map(({ name }) => name).sort();

describe('publicAccess listing a bare name two apps share', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

  it("lists and runs neither app's entry of that name, and still the names only one app has", async () => {
    const send = await session(await twoAppServer({ tools: ['search', 'delete_ticket'], prompts: ['summarize'] }));

    const tools = await send('tools/list');
    const prompts = await send('prompts/list');
    const calls = await Promise.all(
      ['search', 'desk.search', 'billing.search'].map((name) => send('tools/call', { name, arguments: {} })),
    );
    const gets = await Promise.all(
      ['desk.summarize', 'billing.summarize'].map((name) => send('prompts/get', { name })),
    );
    const completion = await send('completion/complete', {
      ref: { type: 'ref/prompt', name: 'summarize' },
      argument: { name: 'topic', value: 'b' },
    });
    const unique = await send('tools/call', { name: 'delete_ticket', arguments: {} });

    expect(namesOf(tools.result, 'tools')).toEqual(['delete_ticket']);
    expect(namesOf(prompts.result, 'prompts')).toEqual([]);
    for (const refused of [...calls, ...gets, completion]) {
      expect(JSON.stringify(refused)).toContain('not available to anonymous callers');
    }
    expect(JSON.stringify(unique.result)).toContain('deleted');
  });

  it("lists and runs the entry its full name names, and refuses the other app's", async () => {
    const send = await session(await twoAppServer({ tools: ['desk.search'], prompts: ['desk.summarize'] }));

    const tools = await send('tools/list');
    const prompts = await send('prompts/list');
    const deskCall = await send('tools/call', { name: 'desk.search', arguments: {} });
    const billingCall = await send('tools/call', { name: 'billing.search', arguments: {} });
    const deskGet = await send('prompts/get', { name: 'desk.summarize' });
    const billingGet = await send('prompts/get', { name: 'billing.summarize' });

    expect(namesOf(tools.result, 'tools')).toEqual(['desk.search']);
    expect(namesOf(prompts.result, 'prompts')).toEqual(['desk.summarize']);
    expect(JSON.stringify(deskCall)).not.toContain('not available');
    expect(JSON.stringify(deskGet)).toContain('summarize');
    expect(JSON.stringify(deskGet)).not.toContain('not available');
    expect(JSON.stringify(billingCall)).toContain('not available to anonymous callers');
    expect(JSON.stringify(billingGet)).toContain('not available to anonymous callers');
    expect(warnings.filter((message) => message.startsWith('publicAccess.'))).toEqual([]);
  });

  it('warns once at startup per shared bare name, naming the full names to list instead', async () => {
    const server = await twoAppServer({ tools: ['search', 'delete_ticket'], prompts: ['summarize'] });
    const atStartup = warnings.filter((message) => message.startsWith('publicAccess.'));
    const send = await session(server);
    await send('tools/list');
    await send('tools/call', { name: 'billing.search', arguments: {} });

    const notices = warnings.filter((message) => message.startsWith('publicAccess.'));
    expect(atStartup).toEqual(notices);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('publicAccess.tools lists "search"');
    expect(notices[0]).toContain('"billing.search", "desk.search"');
    expect(notices[1]).toContain('publicAccess.prompts lists "summarize"');
    expect(notices[1]).toContain('"billing.summarize", "desk.summarize"');
  });

  it('counts a hidden tool registered after startup', async () => {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'public', publicAccess: { tools: ['search'], prompts: [] } },
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    });
    servers.push(server);
    const scope = server.instance.getScopes()[0] as Scope | undefined;
    if (!scope) throw new Error('the server config produced no scope');
    const send = await session(server);
    const before = await send('tools/list');

    const opsSearch = new ToolInstance(
      {
        kind: ToolKind.FUNCTION,
        provide: () => 'ops results',
        metadata: { name: 'search', inputSchema: {}, visibility: 'hidden' },
      },
      scope.providers,
      { kind: 'app', id: 'ops', ref: Symbol('ops') },
    );
    await opsSearch.ready;
    scope.tools.registerToolInstance(opsSearch);
    const after = await send('tools/list');
    const deskCall = await send('tools/call', { name: 'desk.search', arguments: {} });
    const opsCall = await send('tools/call', { name: 'ops.search', arguments: {} });

    expect(namesOf(before.result, 'tools')).toEqual(['search']);
    expect(namesOf(after.result, 'tools')).toEqual([]);
    expect(JSON.stringify(deskCall)).toContain('not available to anonymous callers');
    expect(JSON.stringify(opsCall)).toContain('not available to anonymous callers');
    expect(warnings.filter((message) => message.startsWith('publicAccess.tools lists "search"'))).toHaveLength(1);
  });

  it('counts two owners of one full name apart, and matches neither by that full name', async () => {
    const server = await twoAppServer({ tools: ['reindex', 'ops.reindex'], prompts: [] });
    const scope = server.instance.getScopes()[0] as Scope | undefined;
    if (!scope) throw new Error('the server config produced no scope');
    for (const ref of [Symbol('ops-eu'), Symbol('ops-us')]) {
      const reindex = new ToolInstance(
        { kind: ToolKind.FUNCTION, provide: () => 'reindexed', metadata: { name: 'reindex', inputSchema: {} } },
        scope.providers,
        { kind: 'plugin', id: 'ops', ref },
      );
      await reindex.ready;
      scope.tools.registerToolInstance(reindex);
    }
    const send = await session(server);

    const tools = await send('tools/list');
    const called = await send('tools/call', { name: 'ops.reindex', arguments: {} });

    expect(namesOf(tools.result, 'tools')).toEqual([]);
    expect(JSON.stringify(called)).toContain('not available to anonymous callers');
  });

  it('leaves a signed-in caller every entry', async () => {
    const server = await twoAppServer({ tools: ['search'], prompts: [] });
    const scope = server.instance.getScopes()[0];
    if (!scope) throw new Error('the server config produced no scope');
    const ctx = { authInfo: { user: { sub: 'user-1' } } };

    const listed = await scope.runFlowForOutput('tools:list-tools', { request: { method: 'tools/list' }, ctx });
    const called = await scope.runFlowForOutput('tools:call-tool', {
      request: { method: 'tools/call', params: { name: 'billing.search', arguments: {} } },
      ctx,
    });

    expect(namesOf(listed as Record<string, unknown>, 'tools')).toEqual([
      'billing.search',
      'delete_ticket',
      'desk.search',
    ]);
    expect(JSON.stringify(called)).toContain('billing results');
  });
});

describe('publicAccess and remote apps whose entries load on first use', () => {
  const upstream: McpRemoteCapabilities = {
    tools: [{ name: 'search', description: 'Search', inputSchema: { type: 'object', properties: {} } }],
    resources: [],
    resourceTemplates: [],
    prompts: [{ name: 'summarize', description: 'Summarize' }],
    fetchedAt: new Date(),
  };

  beforeEach(() => {
    jest
      .spyOn(McpClientService.prototype, 'connect')
      .mockImplementation(async () => ({ status: 'connected' }) as unknown as McpClientConnection);
    jest.spyOn(McpClientService.prototype, 'discoverCapabilities').mockResolvedValue(upstream);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Two remote apps under one namespace, so both name their entries `crm.search` and `crm.summarize`; only the first is loaded. */
  async function withOneLoaded(publicAccess: { tools: string[]; prompts: string[]; resources?: string[] }) {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [
        App.remote('http://localhost:65530/mcp', { name: 'crm-eu', namespace: 'crm' }),
        App.remote('http://localhost:65531/mcp', { name: 'crm-us', namespace: 'crm' }),
      ],
      auth: { mode: 'public', publicAccess },
    });
    servers.push(server);
    const scope = server.instance.getScopes()[0] as Scope | undefined;
    if (!scope) throw new Error('the server config produced no scope');
    const [first, second] = scope.providers.getRegistries('AppRegistry').flatMap((registry) => registry.getApps());
    await (first as unknown as { ensureCapabilitiesLoaded(): Promise<void> }).ensureCapabilitiesLoaded();
    return { server, scope, unloaded: second };
  }

  it('loads every remote app before deciding on a bare name in a completion', async () => {
    const { server, unloaded } = await withOneLoaded({ tools: [], prompts: ['crm.summarize'] });
    expect(unloaded?.prompts.getPrompts(true)).toEqual([]);

    const completion = await (
      await session(server)
    )('completion/complete', {
      ref: { type: 'ref/prompt', name: 'crm.summarize' },
      argument: { name: 'topic', value: 'b' },
    });

    expect(JSON.stringify(completion)).toContain('not available to anonymous callers');
  });

  it("loads every remote app before deciding on a bare name in a skill's tool listing", async () => {
    const { scope } = await withOneLoaded({ tools: ['crm.search'], prompts: [] });

    const listed = await skillToolsListedFor(
      scope,
      { availableTools: ['crm.search'], missingTools: [], isComplete: true, skill: { name: 'triage' } },
      {},
    );

    expect(listed.availableTools).toEqual([]);
  });

  it('loads every remote app before deciding on a bare resource name in a subscription or a read', async () => {
    jest.spyOn(McpClientService.prototype, 'discoverCapabilities').mockImplementation(async (appId: string) => ({
      ...upstream,
      resources: [{ name: 'status', uri: `${appId}://status`, mimeType: 'text/plain' }],
    }));
    const { server, scope } = await withOneLoaded({ tools: [], prompts: [], resources: ['crm.status'] });
    expect(scope.resources.getResources(true).map(({ uri }) => uri)).toEqual(['crm-eu://status']);

    const subscribe = scope.runFlowForOutput('resources:subscribe', {
      request: { method: 'resources/subscribe', params: { uri: 'crm-eu://status' } },
      ctx: { authInfo: {} },
    });
    const read = await (await session(server))('resources/read', { uri: 'crm-eu://status' });

    await expect(subscribe).rejects.toThrow('not available to anonymous callers');
    expect(JSON.stringify(read)).toContain('not available to anonymous callers');
  });

  it("counts a bare name in a remote app's namespace as shared while that app's entries fail to load", async () => {
    jest.spyOn(McpClientService.prototype, 'discoverCapabilities').mockImplementation(async (appId: string) => {
      if (appId === 'crm-us') throw new Error('unreachable');
      return upstream;
    });
    const bare = await withOneLoaded({ tools: ['crm.search'], prompts: [] });
    const qualified = await withOneLoaded({ tools: ['crm-eu.crm.search'], prompts: [] });

    const bareSend = await session(bare.server);
    const bareList = await bareSend('tools/list');
    const bareCall = await bareSend('tools/call', { name: 'crm-eu.crm.search', arguments: {} });
    const qualifiedList = await (await session(qualified.server))('tools/list');

    expect(namesOf(bareList.result, 'tools')).toEqual([]);
    expect(JSON.stringify(bareCall)).toContain('not available to anonymous callers');
    expect(namesOf(qualifiedList.result, 'tools')).toEqual(['crm.search']);
  });

  it('allows a remote entry by its full name', async () => {
    const { scope } = await withOneLoaded({ tools: ['crm-eu.crm.search'], prompts: [] });

    const listed = await skillToolsListedFor(
      scope,
      { availableTools: ['crm.search'], missingTools: [], isComplete: true, skill: { name: 'triage' } },
      {},
    );

    expect(listed.availableTools).toEqual(['crm.search']);
  });
});

@Tool({ name: 'reindex', inputSchema: {} })
class ReindexTool extends ToolContext {
  async execute() {
    return 'reindexed';
  }
}

@Plugin({ name: 'ops', tools: [ReindexTool] })
class OpsPlugin {}

@App({ id: 'desk', name: 'Desk', tools: [SearchTool], plugins: [OpsPlugin] })
class DeskWithOps {}

@App({ id: 'billing', name: 'Billing', tools: [BillingSearchTool], plugins: [OpsPlugin] })
class BillingWithOps {}

describe('publicAccess and one plugin installed in two apps', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

  async function withOps(publicAccess: { tools: string[]; prompts: string[] }) {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskWithOps, BillingWithOps],
      auth: { mode: 'public', publicAccess },
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    });
    servers.push(server);
    return server;
  }

  it("counts each app's copy of the plugin's tool, so neither matches the tool's name", async () => {
    const server = await withOps({ tools: ['reindex', 'ops.reindex', 'desk.search'], prompts: [] });
    const notices = warnings.filter((message) => message.startsWith('publicAccess.'));
    const send = await session(server);

    const tools = await send('tools/list');
    const bare = await send('tools/call', { name: 'reindex', arguments: {} });
    const full = await send('tools/call', { name: 'ops.reindex', arguments: {} });
    const desk = await send('tools/call', { name: 'desk.search', arguments: {} });

    expect(namesOf(tools.result, 'tools')).toEqual(['desk.search']);
    expect(JSON.stringify(bare)).toContain('not available to anonymous callers');
    expect(JSON.stringify(full)).toContain('not available to anonymous callers');
    expect(JSON.stringify(desk)).not.toContain('not available');
    expect(notices).toEqual([
      expect.stringContaining('publicAccess.tools lists "reindex", which more than one app\'s entry has'),
      expect.stringContaining('publicAccess.tools lists "ops.reindex", which more than one app\'s entry has'),
    ]);
  });
});
