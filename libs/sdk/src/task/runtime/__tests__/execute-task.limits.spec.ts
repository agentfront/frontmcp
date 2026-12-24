/**
 * A task worker of a server with limits leaves the task's own call to the server, which counted it for the user who made
 * it before it started the worker: the worker itself knows no user to count it for.
 */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import type { PartitionKeyContext } from '@frontmcp/guard';
import { mkdtemp, rm } from '@frontmcp/utils';

import { App, frontMcpMetadataSchema, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import type { Scope } from '../../../scope/scope.instance';
import { RUN_TASK_LIMITS_ENV_VAR } from '../../helpers/cli-task-runner';
import { executeTaskWorker } from '../execute-task';

/** A partition of the host's own, which every request of this server has. */
function partitionOfUser({ userId }: PartitionKeyContext): string {
  if (!userId) throw new Error('the call has no user');
  return userId;
}

@Tool({
  name: 'export_report',
  inputSchema: {},
  execution: { taskSupport: 'optional' },
  rateLimit: { maxRequests: 1, windowMs: 60_000, partitionBy: partitionOfUser },
})
class ExportReportTool extends ToolContext {
  async execute() {
    return { exported: true };
  }
}

@App({ id: 'ops', name: 'Ops', tools: [ExportReportTool] })
class OpsApp {}

const SESSION_ID = 'task-limits-session';

describe('task worker of a server with limits', () => {
  let dir: string;
  const previous = { logs: process.env['FRONTMCP_LOG_DIR'], limits: process.env[RUN_TASK_LIMITS_ENV_VAR] };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-task-limits-'));
    process.env['FRONTMCP_LOG_DIR'] = path.join(dir, 'logs');
    process.env[RUN_TASK_LIMITS_ENV_VAR] = '1';
  });

  afterAll(async () => {
    for (const [name, value] of [
      ['FRONTMCP_LOG_DIR', previous.logs],
      [RUN_TASK_LIMITS_ENV_VAR, previous.limits],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("runs the task's call without counting it again", async () => {
    const config: FrontMcpConfigInput = {
      info: { name: 'task-limits', version: '1.0.0' },
      apps: [OpsApp],
      tasks: { sqlite: { path: path.join(dir, 'tasks.db') } },
      logging: { level: LogLevel.Off },
    };
    const host = new FrontMcpInstance(frontMcpMetadataSchema.parse(config));
    await host.ready;
    const scope = host.getPrimaryScope() as Scope;
    const store = scope.taskStore;
    if (!store) throw new Error('expected a task store');
    const now = Date.now();
    try {
      await store.create({
        taskId: 'task-report',
        sessionId: SESSION_ID,
        status: 'working',
        createdAt: new Date(now).toISOString(),
        lastUpdatedAt: new Date(now).toISOString(),
        ttlMs: 60_000,
        expiresAt: now + 60_000,
        request: { method: 'tools/call', params: { name: 'export_report', arguments: {} } },
        scopeId: scope.id,
      });

      await executeTaskWorker(config, 'task-report');

      expect((await store.get('task-report', SESSION_ID))?.status).toBe('completed');
    } finally {
      await (store as unknown as { destroy?: () => Promise<void> }).destroy?.();
    }
  });
});
