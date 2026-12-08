import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { App, frontMcpMetadataSchema, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../../scope/scope.instance';

@Tool({ name: 'export_report', inputSchema: {}, execution: { taskSupport: 'optional' } })
class ExportReportTool extends ToolContext {
  async execute() {
    return 'done';
  }
}

@App({ id: 'reports', name: 'Reports', tools: [ExportReportTool] })
class ReportsApp {}

describe('the task runner a scope installs', () => {
  let dir: string;
  const instances: FrontMcpInstance[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-task-runner-'));
  });

  afterAll(async () => {
    for (const instance of instances) await instance.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  async function startWith(
    tasks: FrontMcpConfigInput['tasks'],
    server: Pick<FrontMcpConfigInput, 'sqlite'> = {},
  ): Promise<Scope> {
    const config: FrontMcpConfigInput = {
      info: { name: 'task-runner', version: '1.0.0' },
      apps: [ReportsApp],
      tasks,
      logging: { level: LogLevel.Off },
      ...server,
    };
    const instance = new FrontMcpInstance(frontMcpMetadataSchema.parse(config));
    instances.push(instance);
    await instance.ready;
    return instance.getPrimaryScope() as Scope;
  }

  it('runs tasks in process by default', async () => {
    const scope = await startWith({});

    expect(scope.tasks?.runner?.kind).toBe('in-process');
  });

  it("spawns workers with tasks.runner: 'cli'", async () => {
    const scope = await startWith({ runner: 'cli', sqlite: { path: path.join(dir, 'tasks.db') } });

    expect(scope.tasks?.runner?.kind).toBe('cli');
  });

  it("refuses tasks.runner: 'cli' without a store a worker can share", async () => {
    await expect(startWith({ runner: 'cli' })).rejects.toThrow('requires a persistent backend');
  });

  describe('with no Redis in the environment', () => {
    const redisEnv = ['REDIS_URL', 'REDIS_HOST', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'];
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const name of redisEnv) {
        saved[name] = process.env[name];
        delete process.env[name];
      }
    });

    afterEach(() => {
      for (const name of redisEnv) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    });

    it("spawns workers with tasks.runner: 'cli' on a tasks.storage SQLite store", async () => {
      const scope = await startWith({
        runner: 'cli',
        storage: { type: 'sqlite', sqlite: { path: path.join(dir, 'tasks-storage.db') } },
      });

      expect(scope.tasks?.runner?.kind).toBe('cli');
      expect((scope as unknown as { taskBackendType?: string }).taskBackendType).toBe('sqlite');
    });

    it("refuses tasks.runner: 'cli' when tasks.storage: { type: 'auto' } resolves to memory", async () => {
      await expect(startWith({ runner: 'cli', storage: { type: 'auto' } })).rejects.toThrow(
        'requires a persistent backend',
      );
    });
  });

  it('keeps tasks in the store tasks.storage names, not the top-level sqlite', async () => {
    const scope = await startWith({ storage: { type: 'memory' } }, { sqlite: { path: path.join(dir, 'server.db') } });

    expect((scope as unknown as { taskBackendType?: string }).taskBackendType).toBe('memory');
  });

  it('backs tasks with the top-level sqlite when the tasks block names no store', async () => {
    const scope = await startWith({}, { sqlite: { path: path.join(dir, 'server-default.db') } });

    expect((scope as unknown as { taskBackendType?: string }).taskBackendType).toBe('sqlite');
  });
});
