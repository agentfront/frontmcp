/** Tasks of `tasks.runner: 'cli'` count in the limits of a server under `future.strictTaskLimits`; else a warning says so. */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { CallToolResultSchema, CreateTaskResultSchema } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';
import { mkdtemp, rm } from '@frontmcp/utils';

import { serveWithWarnings } from '../../__test-utils__/helpers/logged-warnings.helpers';
import { App, Tool, ToolContext } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { createInMemoryServer } from '../../transport/in-memory-server';
import { CliTaskRunner } from '../helpers/cli-task-runner';

const LIMIT = { maxRequests: 2, windowMs: 3_600_000 };

@Tool({ name: 'export_books', inputSchema: {}, execution: { taskSupport: 'optional' }, rateLimit: LIMIT })
class ExportBooksTool extends ToolContext {
  async execute() {
    return { exported: true };
  }
}

@Tool({ name: 'plain', inputSchema: {}, rateLimit: LIMIT })
class PlainTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportBooksTool, PlainTool] })
class DeskApp {}

describe('the limits of tasks in worker processes', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-task-limits-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Starts three tasks, one after the other, whose workers end at once. */
  async function startThree(future: { strictTaskLimits?: boolean }) {
    const { server, warnings } = await serveWithWarnings({
      apps: [DeskApp],
      future,
      tasks: {
        enabled: true,
        runner: 'cli',
        cliRunnerCommand: { exe: process.execPath, args: ['-e', ''] },
        sqlite: { path: path.join(dir, 'tasks.db') },
      },
    });
    const connection = await createInMemoryServer(server.scope as Scope, { sessionId: 'desk' });
    const client = new Client({ name: 'desk', version: '1.0.0' }, { capabilities: {} });
    await client.connect(connection.clientTransport);
    const spawned = jest.spyOn(CliTaskRunner.prototype as never, 'spawnWorker' as never);
    try {
      const taskIds: string[] = [];
      for (let index = 0; index < 3; index++) {
        const call = { name: 'export_books', arguments: {}, task: { ttl: 60_000 } };
        const { task } = await client.request({ method: 'tools/call', params: call }, CreateTaskResultSchema);
        taskIds.push(task.taskId);
      }
      const result = await client
        .request({ method: 'tasks/result', params: { taskId: taskIds[2] } }, CallToolResultSchema.partial())
        .catch((error: Error) => ({ _meta: { code: error.message } }));
      return { third: result, workers: spawned.mock.calls.length, warnings };
    } finally {
      spawned.mockRestore();
      await client.close();
      await connection.close();
      await server.dispose();
    }
  }

  it('count under the option: the task over the limit ends with the error of a call, and starts no worker', async () => {
    const { third, workers, warnings } = await startThree({ strictTaskLimits: true });

    expect(third).toMatchObject({ isError: true, _meta: { code: 'RATE_LIMIT_EXCEEDED' } });
    expect(workers).toBe(2);
    expect(warnings.filter((message) => message.includes('strictTaskLimits'))).toEqual([]);
  });

  it('do not count without it, and a warning at startup names the tools with tasks and limits', async () => {
    const { workers, warnings } = await startThree({});

    expect(workers).toBe(3);
    expect(warnings.filter((message) => message.includes('strictTaskLimits'))).toEqual([
      expect.stringContaining("(tasks.runner: 'cli'): export_books."),
    ]);
  });
});
