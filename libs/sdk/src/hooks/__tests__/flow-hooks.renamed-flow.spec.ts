/** `handle:mcp-20260728` was `handle:mcp-202607280728` before 2.0: hooks and runs of the flow take either name. */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, FlowHooksOf, Plugin, Tool, ToolContext, type FlowName, type FrontMcpConfigInput } from '../../common';
import { currentFlowName } from '../../common/flow/flow-name.utils';
import { FlowNotRegisteredError } from '../../errors';
import type FlowRegistry from '../../flows/flow.registry';

const ran: string[] = [];

@Plugin({ name: 'watcher' })
class WatcherPlugin {
  @(FlowHooksOf('handle:mcp-20260728').Will('parseInput'))
  byName() {
    ran.push('byName');
  }

  @(FlowHooksOf('handle:mcp-202607280728').Will('parseInput'))
  byNameBefore() {
    ran.push('byNameBefore');
  }
}

@Tool({ name: 'stamp', inputSchema: {} })
class StampTool extends ToolContext {
  async execute() {
    ran.push('stamp');
    return { ok: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [StampTool] })
class DeskApp {}

describe('a flow with a name of before', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    const config = { info: { name: 'renamed', version: '1.0.0' }, apps: [DeskApp], plugins: [WatcherPlugin] };
    server = await createTestFetchServer(config as unknown as FrontMcpConfigInput);
  });
  beforeEach(() => {
    ran.length = 0;
  });
  afterAll(() => server.instance.shutdown());

  it('runs the hooks of both names, in the order they were registered', async () => {
    const { status } = await rpc20260728(server.handler, 'tools/call', { name: 'stamp', arguments: {} });
    expect(status).toBe(200);
    expect(ran).toEqual(['byName', 'byNameBefore', 'stamp']);
  });

  it('finds the flow for either name', async () => {
    const { scopeFlows } = server.instance.getScopes()[0] as unknown as { scopeFlows: FlowRegistry };
    const run = (name: string) => Promise.resolve().then(() => scopeFlows.runFlow(name as FlowName, {} as never));

    for (const name of ['handle:mcp-20260728', 'handle:mcp-202607280728']) {
      await expect(run(name)).rejects.not.toBeInstanceOf(FlowNotRegisteredError);
    }
    await expect(run('handle:mcp-unknown')).rejects.toBeInstanceOf(FlowNotRegisteredError);
  });

  it('currentFlowName() leaves every other name', () => {
    expect(currentFlowName('handle:mcp-202607280728')).toBe('handle:mcp-20260728');
    expect(currentFlowName('tools:call-tool')).toBe('tools:call-tool');
    expect(currentFlowName('constructor' as never)).toBe('constructor');
  });
});
