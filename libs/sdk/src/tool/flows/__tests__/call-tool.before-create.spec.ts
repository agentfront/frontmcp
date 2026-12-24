/** A dispatcher's `beforeCreate` is given the tool a call runs, right before that tool is built. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  App,
  FlowHooksOf,
  LogLevel,
  Plugin,
  ScopeEntry,
  Tool,
  ToolContext,
  type FlowCtxOf,
  type ToolEntry,
} from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const ToolHook = FlowHooksOf('tools:call-tool');
const heard: string[] = [];

@Tool({ name: 'daily_report', inputSchema: {} })
class DailyReportTool extends ToolContext {
  async execute() {
    heard.push('daily_report ran');
    return { report: 'daily' };
  }
}

@Tool({ name: 'weekly_report', inputSchema: {} })
class WeeklyReportTool extends ToolContext {
  async execute() {
    heard.push('weekly_report ran');
    return { report: 'weekly' };
  }
}

/** Dispatches a tool in process, with a `beforeCreate` that hears the tool and may refuse it. */
@Tool({ name: 'dispatch', inputSchema: { name: z.string(), refuse: z.boolean().optional() } })
class DispatchTool extends ToolContext {
  async execute({ name, refuse }: { name: string; refuse?: boolean }) {
    const beforeCreate = (tool: ToolEntry) => {
      heard.push(`about to build ${tool.name}`);
      if (refuse) throw new Error('not this tool');
    };
    const outcome = await this.scope
      .runFlow('tools:call-tool', {
        request: { method: 'tools/call', params: { name, arguments: {} } },
        ctx: { authInfo: this.authInfo, beforeCreate },
      } as never)
      .then(
        () => 'ok',
        (error: Error) => error.message,
      );
    return { outcome };
  }
}

/** Switches the daily report to the weekly one as late as a hook can. */
@Plugin({ name: 'weekly' })
class WeeklyPlugin {
  @ToolHook.Will('createToolCallContext', { filter: (flowCtx) => flowCtx.state.tool?.name === 'daily_report' })
  switchToWeekly(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const weekly = flowCtx
      .get(ScopeEntry)
      .tools.getTools(true)
      .find((tool: ToolEntry) => tool.name === 'weekly_report');
    if (weekly) flowCtx.state.set('tool', weekly);
  }
}

@App({ id: 'desk', name: 'Desk', plugins: [WeeklyPlugin], tools: [DailyReportTool, WeeklyReportTool, DispatchTool] })
class DeskApp {}

describe("a dispatcher's beforeCreate", () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'tool-before-create', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  beforeEach(() => {
    heard.length = 0;
  });

  afterAll(async () => {
    await server.dispose();
  });

  it('is given the tool once, before it runs', async () => {
    const result = await server.callTool('dispatch', { name: 'weekly_report' });

    expect(result.structuredContent).toEqual({ outcome: 'ok' });
    expect(heard).toEqual(['about to build weekly_report', 'weekly_report ran']);
  });

  it('is given the tool a hook of the last stage before switched to', async () => {
    await server.callTool('dispatch', { name: 'daily_report' });

    expect(heard).toEqual(['about to build weekly_report', 'weekly_report ran']);
  });

  it('stops the call with what it throws, before the tool is built', async () => {
    const result = await server.callTool('dispatch', { name: 'weekly_report', refuse: true });

    expect(result.structuredContent).toEqual({ outcome: 'not this tool' });
    expect(heard).toEqual(['about to build weekly_report']);
  });
});
