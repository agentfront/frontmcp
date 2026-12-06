/**
 * A direct `callTool()` of a tool the caller cannot call is refused by the tools/call gate before any app hook runs,
 * as the MCP `tools/call` handler refuses it (#1704). The call is its own request: the gate judges it as its flow
 * does, not by a request it is made in.
 */
import 'reflect-metadata';

import { App, FlowHooksOf, LogLevel, Plugin, Tool, ToolContext } from '../../common';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../../scope';
import { SKILLS_ONLY_REQUEST } from '../../skill/skill-mode.utils';

const hookRuns: string[] = [];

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

const CallToolHook = FlowHooksOf('tools:call-tool');

@Plugin({ name: 'call-watcher' })
class CallWatcherPlugin {
  @CallToolHook.Will('parseInput')
  watch() {
    hookRuns.push('parseInput');
  }
}

@App({ id: 'desk', name: 'Desk', tools: [EchoTool, PurgeCacheTool], plugins: [CallWatcherPlugin] })
class DeskApp {}

describe('DirectMcpServer.callTool and the tools/call gate', () => {
  let direct: Awaited<ReturnType<typeof FrontMcpInstance.createDirect>>;

  beforeAll(async () => {
    direct = await FrontMcpInstance.createDirect({
      info: { name: 'direct-tool-gate', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await direct.dispose();
  });

  beforeEach(() => {
    hookRuns.length = 0;
  });

  it.each([
    ['an unknown tool', 'no_such_tool'],
    ['an internal tool', 'purge_cache'],
  ])('refuses %s with -32602 TOOL_NOT_FOUND before any app hook runs', async (_case, name) => {
    await expect(direct.callTool(name, {})).rejects.toMatchObject({
      code: -32602,
      data: { code: 'TOOL_NOT_FOUND' },
    });
    expect(hookRuns).toEqual([]);
  });

  it('runs a callable tool when the call is made inside a skills-only request', async () => {
    const contextStorage = (direct.scope as Scope).providers.get(FrontMcpContextStorage);

    const result = await contextStorage.run({ sessionId: 'planner', scopeId: direct.scope.id }, () => {
      contextStorage.getStore()?.set(SKILLS_ONLY_REQUEST, true);
      return direct.callTool('echo', {});
    });

    expect(result.isError).toBeFalsy();
    expect(hookRuns).toEqual(['parseInput']);
  });

  it('runs a callable tool through its flow and hooks', async () => {
    const result = await direct.callTool('echo', {});

    expect(result.isError).toBeFalsy();
    expect(hookRuns).toEqual(['parseInput']);
  });
});
