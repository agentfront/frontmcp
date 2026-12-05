/**
 * `listJobs()` and `listWorkflows()` of a `connect()` client list nothing on a server without jobs or workflows,
 * instead of failing to parse the "not found" text as JSON. Another failed job call rejects with its error result.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, LogLevel, Tool } from '../../common';
import { JobContext, ToolContext } from '../../common/interfaces';
import { ToolCallError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { DirectClient } from '../client.types';
import type { DirectMcpServer } from '../direct.types';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@Job({ name: 'nightly_report', inputSchema: {}, outputSchema: { ok: z.boolean() } })
class NightlyReportJob extends JobContext {
  async execute() {
    return { ok: true };
  }
}

@App({ id: 'plain', name: 'Plain', tools: [PingTool] })
class PlainApp {}

@App({ id: 'reports', name: 'Reports', tools: [PingTool], jobs: [NightlyReportJob] })
class ReportsApp {}

async function connectTo(config: Parameters<typeof FrontMcpInstance.createDirect>[0]) {
  const server = await FrontMcpInstance.createDirect(config);
  return { server, client: await server.connect() };
}

describe('job and workflow listings of a connect() client', () => {
  let opened: Array<{ server: DirectMcpServer; client: DirectClient }> = [];

  afterEach(async () => {
    for (const { client, server } of opened) {
      await client.close();
      await server.dispose();
    }
    opened = [];
  });

  it('lists no jobs and no workflows on a server without them', async () => {
    const connection = await connectTo({
      info: { name: 'no-jobs', version: '1.0.0' },
      apps: [PlainApp],
      logging: { level: LogLevel.Off },
    });
    opened.push(connection);

    await expect(connection.client.listJobs()).resolves.toEqual({ jobs: [], count: 0 });
    await expect(connection.client.listWorkflows()).resolves.toEqual({ workflows: [], count: 0 });
  });

  it('rejects another job call with the unknown-tool protocol error, not a JSON SyntaxError', async () => {
    const connection = await connectTo({
      info: { name: 'no-jobs', version: '1.0.0' },
      apps: [PlainApp],
      logging: { level: LogLevel.Off },
    });
    opened.push(connection);

    const error = await connection.client.getJobStatus('run-1').catch((e: unknown) => e);

    // An unknown tool is JSON-RPC -32602 with data.code TOOL_NOT_FOUND (#1704)
    expect(error).not.toBeInstanceOf(ToolCallError);
    expect(error).toMatchObject({ code: -32602, data: { code: 'TOOL_NOT_FOUND', tool: 'get_job_status' } });
  });

  it('still lists the jobs of a server with jobs', async () => {
    const connection = await connectTo({
      info: { name: 'with-jobs', version: '1.0.0' },
      apps: [ReportsApp],
      jobs: { enabled: true },
      logging: { level: LogLevel.Off },
    });
    opened.push(connection);

    const listed = await connection.client.listJobs();

    expect(listed.jobs.map((job) => job.name)).toEqual(['nightly_report']);
    expect(listed.count).toBe(1);
  });
});
