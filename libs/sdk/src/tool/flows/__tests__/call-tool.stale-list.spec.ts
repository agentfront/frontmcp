/**
 * A session whose tool list changed is answered STALE_TOOL_LIST only for a tool the list it was shown named (#1704).
 * A name it was never shown (an internal tool's, or one whose authorities refuse the caller) is answered as an unknown
 * tool.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import type { Scope } from '../../../scope/scope.instance';

@Tool({ name: 'always_on', inputSchema: {} })
class AlwaysOnTool extends ToolContext {
  async execute() {
    return 'on';
  }
}

@Tool({ name: 'internal_helper', inputSchema: {}, visibility: 'internal' })
class InternalHelperTool extends ToolContext {
  async execute() {
    return 'internal';
  }
}

@Tool({ name: 'staff_report', inputSchema: {}, authorities: { roles: { any: ['staff'] } } })
class StaffReportTool extends ToolContext {
  async execute() {
    return 'staff';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [AlwaysOnTool, InternalHelperTool, StaffReportTool] })
class DeskApp {}

async function codeOfStaleCall(name: string): Promise<unknown> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'stale-list', version: '1.0.0' },
    apps: [DeskApp],
    authorities: { claimsMapping: { roles: 'roles' } },
    logging: { level: LogLevel.Off },
  });
  const [scope] = instance.getScopes() as Scope[];
  try {
    scope.notifications.registerServer('session-1', {} as Parameters<typeof scope.notifications.registerServer>[1]);
    const ctx = { authInfo: { sessionId: 'session-1' } };
    await scope.runFlowForOutput('tools:list-tools', { request: { method: 'tools/list', params: {} }, ctx });
    scope.tools.notifyListChanged();

    const refusal = await scope
      .runFlowForOutput('tools:call-tool', { request: { method: 'tools/call', params: { name, arguments: {} } }, ctx })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    return (refusal as { code?: string } | undefined)?.code;
  } finally {
    await scope.dispose();
  }
}

describe('a call from a session whose tool list changed', () => {
  it('answers a tool that does not exist as unknown: the session was never shown it', async () => {
    expect(await codeOfStaleCall('no_such_tool')).toBe('TOOL_NOT_FOUND');
  });

  it('answers an internal tool the same way', async () => {
    expect(await codeOfStaleCall('internal_helper')).toBe('TOOL_NOT_FOUND');
  });

  it('answers a tool whose authorities refuse the caller the same way', async () => {
    expect(await codeOfStaleCall('staff_report')).toBe('TOOL_NOT_FOUND');
  });
});
