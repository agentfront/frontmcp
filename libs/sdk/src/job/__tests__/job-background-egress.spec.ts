/**
 * A background run started without a caller context (a trigger, in-process code) gets a fresh context. Its
 * `this.fetch()` follows the server's `fetch.egress`, as a run that copies a caller's context does (BC2-028).
 */
import 'reflect-metadata';

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { type JobExecutionManager } from '../execution/job-execution.manager';

@Job({ name: 'call_local', inputSchema: { url: z.string() }, outputSchema: { body: z.string() } })
class CallLocalJob extends JobContext {
  async execute({ url }: { url: string }) {
    return { body: await (await this.fetch(url)).text() };
  }
}

@App({ id: 'local', name: 'Local', jobs: [CallLocalJob] })
class LocalApp {}

describe('a background run without a caller context', () => {
  let upstream: Server;
  let url: string;
  let server: DirectMcpServer;
  let manager: JobExecutionManager;
  let scope: Scope;

  beforeAll(async () => {
    upstream = createServer((_request, response) => response.end('local answer'));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`;
    server = await FrontMcpInstance.createDirect({
      info: { name: 'job-background-egress', version: '1.0.0' },
      apps: [LocalApp],
      logging: { level: LogLevel.Off },
      fetch: { egress: { allowPrivate: true } },
    });
    scope = (server as unknown as { scope: Scope }).scope;
    const executionManager = (scope as unknown as { _jobExecutionManager?: JobExecutionManager })._jobExecutionManager;
    if (!executionManager) throw new Error('jobs are not enabled');
    manager = executionManager;
  });

  afterAll(async () => {
    await server.dispose();
    await new Promise((resolve) => upstream.close(resolve));
  });

  it("fetches under the server's fetch.egress", async () => {
    const job = scope.jobs?.findByName('call_local');
    if (!job) throw new Error('call_local is not registered');

    const { runId } = await manager.executeJob(job, { url }, { background: true, authInfo: {} });

    let run = await manager.getStatus(runId);
    for (let poll = 0; poll < 200 && run?.state !== 'completed' && run?.state !== 'failed'; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      run = await manager.getStatus(runId);
    }
    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { body: 'local answer' } }));
  });
});
