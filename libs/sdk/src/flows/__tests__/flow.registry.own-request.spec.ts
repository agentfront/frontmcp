/**
 * A flow run with a request of its own: a call to a direct server, a `connect()` client's request, a flow marked
 * `ownRequest`. It runs for the caller it names, and leaves a request around it as it was.
 */
import 'reflect-metadata';

import { getAgentCallChain, runAsAgent } from '../../agent/agent-call-chain';
import { App, FlowHooksOf, LogLevel, Plugin, skill, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { getCallSurface, runOnSurface } from '../../context/call-surface';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { getRunningTool, runAsTool } from '../../context/running-tool';
import { type DirectClient } from '../../direct/client.types';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';

const storage = new FrontMcpContextStorage();
let scope: Scope;

/** What code of the server reads of the request it runs in. */
const whatHolds = () => ({
  caller: storage.getStore()?.authInfo.user?.sub ?? 'nobody',
  surface: getCallSurface(),
  tool: getRunningTool()?.name,
  agents: getAgentCallChain().map(({ id }) => id),
  skillSession: scope.skillSession?.getActiveSession()?.sessionId,
});

/** What a hook that runs before the tool saw, for each call. */
const beforeTheTool: Array<ReturnType<typeof whatHolds>> = [];

const ToolCallHook = FlowHooksOf('tools:call-tool');

@Plugin({ name: 'watcher' })
class WatcherPlugin {
  @ToolCallHook.Will('parseInput')
  note() {
    beforeTheTool.push(whatHolds());
  }
}

@Tool({ name: 'what_holds', inputSchema: {} })
class WhatHoldsTool extends ToolContext {
  async execute() {
    return whatHolds();
  }
}

/** A server with a skill keeps skill sessions. */
const Guide = skill({ name: 'guide', description: 'How the desk works', instructions: 'Ask it.' } as never);

@App({ id: 'desk', name: 'Desk', tools: [WhatHoldsTool], plugins: [WatcherPlugin], skills: [Guide] } as never)
class DeskApp {}

/** Runs `fn` in a tool that an agent called, in a request of `outer` and in its skill session. */
function insideTool<T>(fn: () => Promise<T>): Promise<T> {
  const outer = { sessionId: 'outer-session', scopeId: 'outer', authInfo: { user: { iss: 'x', sub: 'outer' } } };
  const manager = scope.skillSession;
  if (!manager) throw new Error('the server keeps no skill sessions');
  return Promise.resolve(
    storage.run(outer, () =>
      manager.runWithSession('outer-session', () =>
        runAsAgent({ id: 'outer-agent', maxCallDepth: 1 }, () =>
          runOnSurface('agent', () => runAsTool({ name: 'outer_tool', fullName: 'app:desk.outer_tool' }, fn)),
        ),
      ),
    ),
  );
}

describe('a flow with a request of its own', () => {
  let server: DirectMcpServer;
  let client: DirectClient;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'own-request', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    } as unknown as FrontMcpConfigInput);
    scope = server.scope as Scope;
    client = await server.connect({ session: { id: 'inner-session', user: { sub: 'inner' } } });
  });

  afterAll(async () => {
    await client.close();
    await server.dispose();
  });

  beforeEach(() => {
    beforeTheTool.length = 0;
  });

  /** `what_holds` as the caller `inner`, through a flow marked as its own request. */
  const runFlow = () =>
    scope.runFlowForOutput('tools:call-tool', {
      request: { method: 'tools/call', params: { name: 'what_holds', arguments: {} } },
      ctx: { authInfo: { sessionId: 'inner-session', user: { sub: 'inner' } }, ownRequest: true },
    } as never) as Promise<{ structuredContent?: unknown }>;

  const calls: Record<string, () => Promise<{ structuredContent?: unknown }>> = {
    'a call to a direct server': () =>
      server.callTool('what_holds', {}, { authContext: { sessionId: 'inner-session', user: { sub: 'inner' } } }),
    "a connect() client's call": () => client.callTool('what_holds', {}) as Promise<{ structuredContent?: unknown }>,
    'a flow marked as its own request': runFlow,
  };

  it.each(Object.keys(calls))('runs for the caller it names: %s', async (what) => {
    const { structuredContent } = await calls[what]();

    expect(structuredContent).toMatchObject({ caller: 'inner', tool: 'what_holds', agents: [] });
    expect(beforeTheTool).toEqual([{ caller: 'inner', agents: [] }]);
  });

  it.each(Object.keys(calls))('leaves the request around it as it was: %s', async (what) => {
    const [before, after] = await insideTool(async () => {
      const held = whatHolds();
      await calls[what]();
      return [held, whatHolds()];
    });

    expect(before).toEqual({
      caller: 'outer',
      surface: 'agent',
      tool: 'outer_tool',
      agents: ['outer-agent'],
      skillSession: 'outer-session',
    });
    expect(after).toEqual(before);
  });

  it('keeps the surface set around the call when no request runs, as a webhook source sets it', async () => {
    await runOnSurface('http-trigger', () => runFlow());

    expect(beforeTheTool).toEqual([expect.objectContaining({ surface: 'http-trigger' })]);
  });
});
