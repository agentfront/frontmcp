/** A task whose runner cannot start it: it fails, and the server keeps nothing of it but its record. */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { onConnection } from '../../notification/request-connection';
import { type Scope } from '../../scope/scope.instance';

@Tool({ name: 'export_report', inputSchema: {}, execution: { taskSupport: 'optional' } })
class ExportReportTool extends ToolContext {
  async execute() {
    return { exported: true };
  }
}

@App({ id: 'reports', name: 'Reports', tools: [ExportReportTool] })
class ReportsApp {}

describe('a task that cannot be scheduled', () => {
  const connection = { name: 'desk', notification: async () => undefined } as never;
  let direct: Awaited<ReturnType<typeof FrontMcpInstance.createDirect>>;
  let scope: Scope;

  beforeEach(async () => {
    direct = await FrontMcpInstance.createDirect({
      info: { name: 'reports', version: '1.0.0' },
      apps: [ReportsApp],
      tasks: { enabled: true },
      logging: { level: LogLevel.Off },
    });
    scope = (direct as unknown as { servedScope: Scope }).servedScope;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await direct.dispose();
  });

  const registryOf = () => {
    if (!scope.tasks) throw new Error('expected a task registry');
    return scope.tasks;
  };

  const startTask = () =>
    scope.runFlowForOutput('tools:call-tool', {
      request: { method: 'tools/call', params: { name: 'export_report', arguments: {}, task: { ttl: 60_000 } } },
      ctx: { authInfo: { sessionId: 'desk', transport: onConnection({}, connection) } },
    } as never);

  it('fails, and its connection is forgotten', async () => {
    const registry = registryOf();
    const { runner } = registry;
    if (!runner) throw new Error('expected a runner');
    const run = jest.spyOn(runner, 'run').mockRejectedValue(new Error('no process left'));

    await expect(startTask()).rejects.toThrow();

    const [[record]] = run.mock.calls;
    expect((await scope.taskStore?.get(record.taskId, 'desk'))?.status).toBe('failed');
    expect(registry.connectionOf(record, undefined)).toBeUndefined();
  });

  it('is not stored when the server has no runner', async () => {
    jest.spyOn(registryOf(), 'runner', 'get').mockReturnValue(undefined);
    const store = scope.taskStore;
    if (!store) throw new Error('expected a task store');
    const create = jest.spyOn(store, 'createWithinLimit');

    await expect(startTask()).rejects.toThrow();

    expect(create).not.toHaveBeenCalled();
  });
});
