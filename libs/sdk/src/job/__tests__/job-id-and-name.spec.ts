/**
 * A job's or workflow's `id` is the name it runs under, but `execute_job`, `execute_workflow` and workflow steps
 * find it by its declared `name` too: `@Job({ id: 'a', name: 'b' })` used to be refused as `b`.
 *
 * A model finds the jobs and workflows to run with `list_jobs` and `list_workflows`, which `tools/list` used to hide.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { rejectOnToolError } from '../../__test-utils__/helpers/direct-call.helpers';
import { App, Job, JobContext, LogLevel, Workflow } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Job({ id: 'report-v2', name: 'report', inputSchema: {}, outputSchema: { ok: z.boolean() } })
class ReportJob extends JobContext {
  async execute() {
    return { ok: true };
  }
}

@Job({ name: 'plain', inputSchema: {}, outputSchema: { ok: z.boolean() } })
class PlainJob extends JobContext {
  async execute() {
    return { ok: true };
  }
}

@Workflow({ id: 'nightly-v2', name: 'nightly', steps: [{ id: 'run', jobName: 'report' }] })
class NightlyWorkflow {}

@App({ id: 'reports', name: 'Reports', jobs: [ReportJob, PlainJob], workflows: [NightlyWorkflow] })
class ReportsApp {}

describe('a job or workflow whose id differs from its name', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'job-id-and-name', version: '1.0.0' },
      apps: [ReportsApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it.each(['report-v2', 'report'])('runs the job as "%s", under its id', async (name) => {
    const response = await server.callTool('execute_job', { name });

    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ state: 'completed', result: { ok: true } });
    const status = await server.callTool('get_job_status', {
      runId: (response.structuredContent as { runId: string }).runId,
    });
    expect(status.structuredContent).toMatchObject({ jobName: 'report-v2' });
  });

  it.each(['nightly-v2', 'nightly'])(
    'runs the workflow as "%s", whose step names the job by its name',
    async (name) => {
      const response = await server.callTool('execute_workflow', { name });

      expect(response.isError).not.toBe(true);
      expect(response.structuredContent).toMatchObject({
        state: 'completed',
        result: { stepResults: { run: { state: 'completed' } } },
      });
    },
  );

  it('still refuses a name no job has', async () => {
    await expect(rejectOnToolError(server.callTool('execute_job', { name: 'missing' }))).rejects.toThrow(
      'not found or not permitted',
    );
  });

  it('lists list_jobs and list_workflows in tools/list, and names them in the execute tools', async () => {
    const { tools } = await server.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(byName.has('list_jobs')).toBe(true);
    expect(byName.has('list_workflows')).toBe(true);
    expect(byName.get('execute_job')?.description).toContain('list_jobs');
    expect(byName.get('execute_workflow')?.description).toContain('list_workflows');
  });
});
