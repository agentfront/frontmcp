/**
 * The tools/call gate (#1704, D3): an unknown, hidden or malformed tools/call is a JSON-RPC -32602 protocol error,
 * answered before any flow or app hook runs; a tool the session was listed and that is gone since is
 * STALE_TOOL_LIST, an isError result the model can recover from; a tool that runs only as a task, called without
 * the tasks extension, is -32021 with HTTP 400 on protocol 2026-07-28.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, FlowHooksOf, LogLevel, Plugin, Tool, ToolContext, type ToolEntry } from '../../common';
import { type EnabledSource } from '../../common/metadata/enabled.metadata';
import { registerRuntimeTool } from '../../direct/runtime-tools';
import { ToolNotFoundError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../../scope/scope.instance';
import { SURFACE_META_KEY } from '../../surface';
import { isToolRefusedTo, toolCallRefusal } from '../tool-call-gate';

/** An `enabled` source a test turns on and off. */
class Switch implements EnabledSource {
  private readonly listeners = new Set<() => void>();
  private on = true;

  get(): boolean {
    return this.on;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    for (const listener of [...this.listeners]) listener();
  }
}

const hookRuns: string[] = [];
const reviews = new Switch();

@Tool({ name: 'echo', inputSchema: {} })
class EchoTool extends ToolContext {
  async execute() {
    return 'echo';
  }
}

@Tool({ name: 'purge_cache', inputSchema: {}, visibility: 'internal' })
class PurgeCacheTool extends ToolContext {
  async execute() {
    return 'purged';
  }
}

@Tool({ name: 'cli_only', inputSchema: {}, availableWhen: { surface: ['cli'] } })
class CliOnlyTool extends ToolContext {
  async execute() {
    return 'cli';
  }
}

@Tool({ name: 'browser_only', inputSchema: {}, availableWhen: { runtime: ['browser'] } })
class BrowserOnlyTool extends ToolContext {
  async execute() {
    return 'browser';
  }
}

@Tool({ name: 'review_list', inputSchema: {}, enabled: reviews })
class ReviewListTool extends ToolContext {
  async execute() {
    return 'reviews';
  }
}

@Tool({ name: 'nightly_report', inputSchema: {}, execution: { taskSupport: 'required' } })
class NightlyReportTool extends ToolContext {
  async execute() {
    return 'report';
  }
}

@Tool({ name: 'secret_report', inputSchema: {}, visibility: 'internal', execution: { taskSupport: 'required' } })
class SecretReportTool extends ToolContext {
  async execute() {
    return 'secret';
  }
}

const CallToolHook = FlowHooksOf('tools:call-tool');

/** An app plugin that records every tools/call its hooks see. */
@Plugin({ name: 'call-watcher' })
class CallWatcherPlugin {
  @CallToolHook.Will('parseInput')
  watch() {
    hookRuns.push('parseInput');
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [EchoTool, PurgeCacheTool, CliOnlyTool, BrowserOnlyTool, ReviewListTool, NightlyReportTool, SecretReportTool],
  plugins: [CallWatcherPlugin],
})
class DeskApp {}

type RpcFailure = Error & { code?: number; data?: Record<string, unknown> };

describe('the tools/call gate on a 2025-11-25 session', () => {
  let direct: Awaited<ReturnType<typeof FrontMcpInstance.createDirect>>;
  let client: Awaited<ReturnType<typeof direct.connect>>;

  beforeAll(async () => {
    direct = await FrontMcpInstance.createDirect({
      info: { name: 'tool-call-gate', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
    client = await direct.connect();
  });

  afterAll(async () => {
    await client.close();
    await direct.dispose();
  });

  beforeEach(() => {
    hookRuns.length = 0;
    reviews.set(true);
  });

  const refusalOf = (name: string, args: unknown = {}) =>
    client.callTool(name, args as Record<string, unknown>).then(
      () => undefined,
      (error: RpcFailure) => error,
    );

  it.each([
    ['an unknown tool', 'no_such_tool'],
    ['an internal tool', 'purge_cache'],
    ['a tool availableWhen offers on another surface', 'cli_only'],
  ])('answers %s with -32602 and data.code TOOL_NOT_FOUND, before any app hook runs', async (_case, name) => {
    const refusal = await refusalOf(name);

    expect(refusal).toMatchObject({ code: -32602, data: { code: 'TOOL_NOT_FOUND', tool: name } });
    expect(refusal?.message).toContain(`Tool "${name}" not found`);
    expect(hookRuns).toEqual([]);
  });

  it('says outside production why a tool that exists is hidden, and answers exactly as unknown in production', async () => {
    const developmentAnswer = await refusalOf('browser_only');
    const originalNodeEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      const productionAnswer = await refusalOf('browser_only');
      const unknownAnswer = await refusalOf('no_such_tool');

      expect(developmentAnswer?.message).toContain('availableWhen keeps it from this environment');
      expect(productionAnswer?.message).toBe(unknownAnswer?.message.split('no_such_tool').join('browser_only'));
      expect(productionAnswer?.data).toMatchObject({ code: 'TOOL_NOT_FOUND', tool: 'browser_only' });
      expect(productionAnswer?.data).not.toHaveProperty('stack');
    } finally {
      if (originalNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = originalNodeEnv;
    }
  });

  it('runs a callable tool through its flow and hooks as before', async () => {
    const result = (await client.callTool('echo', {})) as { isError?: boolean };

    expect(result.isError).not.toBe(true);
    expect(hookRuns).toEqual(['parseInput']);
  });

  it('answers a tool the session was listed and that is gone since with STALE_TOOL_LIST, an isError result', async () => {
    const listed = (await client.listTools()) as Array<{ name: string }>;
    expect(listed.map((tool) => tool.name)).toContain('review_list');
    reviews.set(false);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const stale = (await client.callTool('review_list', {})) as { isError?: boolean; _meta?: Record<string, unknown> };

    expect(stale.isError).toBe(true);
    expect(stale._meta).toMatchObject({
      code: 'STALE_TOOL_LIST',
      tool: 'review_list',
      remedy: { say: 'Call tools/list again, then call a tool from the new list.' },
    });
  });

  it('answers a name the session was never listed as unknown, though its list changed since', async () => {
    await client.listTools();
    reviews.set(false);
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(await refusalOf('no_such_tool')).toMatchObject({ code: -32602, data: { code: 'TOOL_NOT_FOUND' } });
  });

  it("answers a malformed tools/call with the MCP SDK's -32602, without data", async () => {
    const refusal = await refusalOf('echo', 'not an object');

    expect(refusal).toMatchObject({ code: -32602, message: expect.stringContaining('Invalid tools/call request: ') });
    expect(refusal?.data).toBeUndefined();
    expect(hookRuns).toEqual([]);
  });
});

describe('the tools/call gate for a call from an older tool list', () => {
  let scope: Scope;

  beforeAll(async () => {
    [scope] = (await FrontMcpInstance.createForGraph({
      info: { name: 'tool-call-gate-older-list', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    }).then((instance) => instance.getScopes())) as Scope[];
  });

  afterAll(async () => {
    await scope.dispose();
  });

  /** A session connected here, which is told of each tool list change. */
  function connectSession(sessionId: string): void {
    const server = { notification: () => undefined };
    scope.notifications.registerServer(
      sessionId,
      server as unknown as Parameters<typeof scope.notifications.registerServer>[1],
    );
  }

  async function listFor(sessionId: string): Promise<string> {
    const listing = await scope.runFlowForOutput('tools:list-tools', {
      request: { method: 'tools/list', params: {} },
      ctx: { authInfo: { sessionId } },
    });
    return listing._meta?.[SURFACE_META_KEY] as string;
  }

  it('leaves to the flow, which answers STALE_TOOL_LIST, a tool the list the call names showed and the latest omits', async () => {
    const sessionId = 'relisted';
    connectSession(sessionId);
    const unregister = await registerRuntimeTool(scope, {
      name: 'nightly_digest',
      execute: () => ({ content: [{ type: 'text', text: 'digest' }] }),
    });
    const olderList = await listFor(sessionId);
    unregister();
    const latestList = await listFor(sessionId);
    const gateFor = (requestMeta?: Record<string, unknown>) =>
      toolCallRefusal(scope, { name: 'nightly_digest', args: {}, requestMeta, ctx: { authInfo: { sessionId } } });

    expect(latestList).not.toBe(olderList);
    expect(await gateFor({ [SURFACE_META_KEY]: olderList })).toBeUndefined();
    expect(await gateFor({ [SURFACE_META_KEY]: latestList })).toBeInstanceOf(ToolNotFoundError);
    expect(await gateFor()).toBeInstanceOf(ToolNotFoundError);
    const flowAnswer = scope.runFlowForOutput('tools:call-tool', {
      request: {
        method: 'tools/call',
        params: { name: 'nightly_digest', arguments: {}, _meta: { [SURFACE_META_KEY]: olderList } },
      },
      ctx: { authInfo: { sessionId } },
    });
    await expect(flowAnswer).rejects.toMatchObject({ code: 'STALE_TOOL_LIST', toolName: 'nightly_digest' });
  });

  it('refuses a tool hidden from the session that names a list another session was given, as an unknown tool', async () => {
    const [viewer, caller] = ['shown-the-tool', 'tool-hidden'];
    connectSession(viewer);
    connectSession(caller);
    const unregister = await registerRuntimeTool(scope, {
      name: 'payroll_export',
      execute: () => ({ content: [{ type: 'text', text: 'exported' }] }),
    });
    const viewersList = await listFor(viewer);
    unregister();
    await listFor(caller);

    expect(
      await toolCallRefusal(scope, {
        name: 'payroll_export',
        args: {},
        requestMeta: { [SURFACE_META_KEY]: viewersList },
        ctx: { authInfo: { sessionId: caller } },
      }),
    ).toBeInstanceOf(ToolNotFoundError);
  });

  it('refuses a name neither list showed', async () => {
    const sessionId = 'never-listed-it';
    connectSession(sessionId);
    const latestList = await listFor(sessionId);

    expect(
      await toolCallRefusal(scope, {
        name: 'no_such_tool',
        args: {},
        requestMeta: { [SURFACE_META_KEY]: latestList },
        ctx: { authInfo: { sessionId } },
      }),
    ).toBeInstanceOf(ToolNotFoundError);
  });
});

describe('DirectMcpServer.callTool() of a tool it cannot call', () => {
  it('rejects with the -32602 protocol error connect() and MCP clients get (BC2-030)', async () => {
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'tool-call-gate-direct', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
    try {
      for (const name of ['never_registered', 'purge_cache']) {
        await expect(server.callTool(name, {})).rejects.toMatchObject({
          code: -32602,
          data: { code: 'TOOL_NOT_FOUND', tool: name },
        });
      }
      await expect(server.callTool('echo', {})).resolves.toMatchObject({ content: expect.any(Array) });
    } finally {
      await server.dispose();
    }
  });
});

describe('the tools/call gate on protocol 2026-07-28', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'tool-call-gate-2026', version: '1.0.0' },
      apps: [DeskApp],
      tasks: { enabled: true, defaultTtlMs: 60_000 },
    });
  });

  afterAll(async () => {
    for (const scope of server.instance.getScopes() as Scope[]) await scope.dispose();
  });

  beforeEach(() => {
    hookRuns.length = 0;
  });

  it('answers an unknown tool with -32602 and HTTP 200', async () => {
    const { status, message } = await rpc20260728(server.handler, 'tools/call', {
      name: 'no_such_tool',
      arguments: {},
    });

    expect(status).toBe(200);
    expect(message.error).toMatchObject({ code: -32602, data: { code: 'TOOL_NOT_FOUND', tool: 'no_such_tool' } });
    expect(hookRuns).toEqual([]);
  });

  it('answers a tool that runs only as a task, called without the tasks extension, with -32021 and HTTP 400', async () => {
    const { status, message } = await rpc20260728(server.handler, 'tools/call', {
      name: 'nightly_report',
      arguments: {},
    });

    expect(status).toBe(400);
    expect(message.error).toMatchObject({
      code: -32021,
      data: {
        code: 'MISSING_REQUIRED_CLIENT_CAPABILITY',
        requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } },
      },
    });
  });

  it('answers a hidden task-only tool as unknown, not with the capability it needs', async () => {
    const { status, message } = await rpc20260728(server.handler, 'tools/call', {
      name: 'secret_report',
      arguments: {},
    });

    expect(status).toBe(200);
    expect(message.error).toMatchObject({ code: -32602, data: { code: 'TOOL_NOT_FOUND' } });
  });
});

describe('isToolRefusedTo', () => {
  let scope: Scope;
  const caller = { user: { sub: 'ada' } };

  @Tool({
    name: 'read_archive',
    inputSchema: { month: z.string().trim() },
    authorities: { attributes: { match: { 'input.month': 'may' } } },
  })
  class ReadArchiveTool extends ToolContext {
    async execute(_input: { month: string }) {
      return 'archive';
    }
  }

  @App({ id: 'archives', name: 'Archives', tools: [ReadArchiveTool, EchoTool] })
  class ArchivesApp {}

  beforeAll(async () => {
    const { instance } = await createTestFetchServer({
      info: { name: 'refused-tools', version: '1.0.0' },
      apps: [ArchivesApp],
      authorities: {},
    });
    scope = instance.getScopes()[0] as Scope;
  });

  afterAll(() => scope.dispose());

  const toolNamed = (name: string) => scope.tools.getTools(true).find((tool) => tool.name === name) as ToolEntry;

  it.each([
    ['any arguments', undefined, false],
    ['arguments its rule admits, as its schema gives them', { month: ' may ' }, false],
    ['arguments its rule refuses', { month: 'june' }, true],
    ['arguments its schema refuses', { month: 5 }, true],
  ])('judges a call with %s', async (_, args, refused) => {
    await expect(isToolRefusedTo(scope, toolNamed('read_archive'), caller, args)).resolves.toBe(refused);
  });

  it('is false for a tool without authorities', async () => {
    await expect(isToolRefusedTo(scope, toolNamed('echo'), caller, {})).resolves.toBe(false);
  });
});
