/**
 * A flow without a finalize stage, such as `tools:list-tools`, still runs its Finally('finalize') hooks when it
 * ends, after a failure as after a success. They are where a plugin closes what it opened for the run: the
 * observability plugin ended a list's span in a Did hook of its last stage, which a failure skips.
 */
import 'reflect-metadata';

import { App, FlowHooksOf, LogLevel, Plugin, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

// Untyped, as the observability plugin declares them: the typed hooks only name the plan's own stages
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ListToolsHook = FlowHooksOf('tools:list-tools' as any);
const ended: Array<{ failed: boolean }> = [];
let failFindTools = false;

@Plugin({ name: 'list-end-probe' })
class ListEndProbe {
  @ListToolsHook.Will('findTools')
  maybeFail() {
    if (failFindTools) throw new Error('the tool catalog is unavailable');
  }

  @ListToolsHook.Finally('finalize')
  recordEnd(flowCtx: { state: { flowError?: unknown } }) {
    ended.push({ failed: flowCtx.state.flowError !== undefined });
  }
}

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return 'pong';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool], plugins: [ListEndProbe] })
class DeskApp {}

describe("Finally('finalize') on a flow without a finalize stage", () => {
  beforeEach(() => {
    ended.length = 0;
  });

  it('runs once when the flow succeeds, and once when a stage fails', async () => {
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
    try {
      failFindTools = false;
      await server.listTools();
      failFindTools = true;
      await expect(server.listTools()).rejects.toThrow();
    } finally {
      failFindTools = false;
      await server.dispose();
    }

    expect(ended).toEqual([{ failed: false }, { failed: true }]);
  });
});
