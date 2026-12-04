/**
 * The job and workflow tools answer each refusal with a FrontMCP error class, so a client reads its code and message
 * in production too (#1704): a server without jobs is `JOBS_DISABLED`, an unknown run is `JOB_RUN_NOT_FOUND` from
 * `get_job_status`, `get_workflow_status` and `cancel_job` alike, a taken name is `JOB_ALREADY_EXISTS`, and removing a
 * job declared in code is `INVALID_INPUT`. Up to 1.x they were plain `Error`s, masked as `SERVER_ERROR`.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel, Workflow } from '../../common';
import { type DirectClient } from '../../direct/client.types';
import { type DirectMcpServer } from '../../direct/direct.types';
import { JobAlreadyExistsError, JobRunNotFoundError, JobsDisabledError, toMcpAnswer } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import ExecuteWorkflowTool from '../../workflow/tools/execute-workflow.tool';
import GetWorkflowStatusTool from '../../workflow/tools/get-workflow-status.tool';
import RegisterWorkflowTool from '../../workflow/tools/register-workflow.tool';
import RemoveWorkflowTool from '../../workflow/tools/remove-workflow.tool';
import UpdateWorkflowTool from '../../workflow/tools/update-workflow.tool';
import CancelJobTool from '../tools/cancel-job.tool';
import ExecuteJobTool from '../tools/execute-job.tool';
import GetJobStatusTool from '../tools/get-job-status.tool';
import RegisterJobTool from '../tools/register-job.tool';
import RemoveJobTool from '../tools/remove-job.tool';
import UpdateJobTool from '../tools/update-job.tool';

type ToolClass = { prototype: { execute(input: unknown): Promise<unknown> } };

/** Runs a tool's execute() on a scope with no jobs system, and returns what it passed to this.fail(). */
async function failureWithoutJobs(tool: ToolClass, input: Record<string, unknown>): Promise<unknown> {
  const context = {
    scope: {},
    authInfo: {},
    fail: (error: unknown) => {
      throw error;
    },
  };
  return tool.prototype.execute.call(context, input).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe('job and workflow tools on a server without jobs', () => {
  it.each<[string, ToolClass, Record<string, unknown>, string]>([
    ['register_job', RegisterJobTool, { name: 'a', script: '' }, 'Jobs system is not enabled'],
    ['execute_job', ExecuteJobTool, { name: 'a' }, 'Jobs system is not enabled'],
    ['get_job_status', GetJobStatusTool, { runId: 'r' }, 'Jobs system is not enabled'],
    ['cancel_job', CancelJobTool, { runId: 'r' }, 'Jobs system is not enabled'],
    ['remove_job', RemoveJobTool, { name: 'a' }, 'Jobs system is not enabled'],
    ['update_job', UpdateJobTool, { name: 'a' }, 'Jobs system is not enabled'],
    ['register_workflow', RegisterWorkflowTool, { name: 'w', steps: [] }, 'Workflows system is not enabled'],
    ['execute_workflow', ExecuteWorkflowTool, { name: 'w' }, 'Workflows system is not enabled'],
    ['get_workflow_status', GetWorkflowStatusTool, { runId: 'r' }, 'Workflows system is not enabled'],
    ['remove_workflow', RemoveWorkflowTool, { name: 'w' }, 'Workflows system is not enabled'],
    ['update_workflow', UpdateWorkflowTool, { name: 'w' }, 'Workflows system is not enabled'],
  ])('%s fails with JobsDisabledError', async (_name, tool, input, message) => {
    const error = await failureWithoutJobs(tool, input);

    expect(error).toBeInstanceOf(JobsDisabledError);
    expect(error).toMatchObject({ code: 'JOBS_DISABLED', isPublic: true, message });
  });

  it('answers JOBS_DISABLED in production with its message and remedy', () => {
    const answer = toMcpAnswer(new JobsDisabledError('job'), { method: 'tools/call', isDevelopment: false });

    expect(answer).toMatchObject({
      outcome: 'result',
      result: {
        isError: true,
        content: [{ type: 'text', text: expect.stringMatching(/^Jobs system is not enabled\nTo fix: /) }],
        _meta: { code: 'JOBS_DISABLED', remedy: { say: expect.stringContaining('jobs: { enabled: true }') } },
      },
    });
  });
});

describe('the job error classes', () => {
  it('JobRunNotFoundError names the run in _meta and the tool that starts such runs in its remedy', () => {
    const answer = toMcpAnswer(new JobRunNotFoundError('r1', 'execute_workflow'), {
      method: 'tools/call',
      isDevelopment: false,
    });

    expect(answer).toMatchObject({
      outcome: 'result',
      result: {
        content: [{ text: 'Run "r1" not found\nTo fix: Use a runId that execute_workflow returned to you' }],
        _meta: { code: 'JOB_RUN_NOT_FOUND', runId: 'r1' },
      },
    });
  });

  it('JobAlreadyExistsError is a public 409 that answers -32603 outside tools/call', () => {
    const error = new JobAlreadyExistsError('nightly', 'workflow');
    const answer = toMcpAnswer(error, { method: 'resources/read', isDevelopment: false });

    expect({ message: error.message, code: error.code, status: error.statusCode }).toEqual({
      message: 'Workflow "nightly" already exists',
      code: 'JOB_ALREADY_EXISTS',
      status: 409,
    });
    expect(answer).toMatchObject({
      outcome: 'protocol',
      jsonRpc: { code: -32603, data: { code: 'JOB_ALREADY_EXISTS' } },
    });
  });
});

@Job({ name: 'report', inputSchema: {}, outputSchema: { ok: z.boolean() } })
class ReportJob extends JobContext {
  async execute() {
    return { ok: true };
  }
}

@Workflow({ name: 'nightly', steps: [{ id: 'run', jobName: 'report' }] })
class NightlyWorkflow {}

@App({ id: 'reports', name: 'Reports', jobs: [ReportJob], workflows: [NightlyWorkflow] })
class ReportsApp {}

describe('job and workflow tools on a server with jobs', () => {
  let server: DirectMcpServer;
  let client: DirectClient;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'job-tool-errors', version: '1.0.0' },
      apps: [ReportsApp],
      logging: { level: LogLevel.Off },
      jobs: { enabled: true, allowDynamicRegistration: true },
    });
    client = await server.connect();
  });

  afterAll(async () => {
    await client.close();
    await server.dispose();
  });

  async function metaOf(tool: string, args: Record<string, unknown>) {
    const result = await client.callTool(tool, args);
    const raw = result as { isError?: boolean; _meta?: Record<string, unknown>; content?: Array<{ text?: string }> };
    return { isError: raw.isError, code: raw._meta?.['code'], text: raw.content?.[0]?.text };
  }

  it.each(['get_job_status', 'get_workflow_status', 'cancel_job'])(
    '%s answers an unknown run with JOB_RUN_NOT_FOUND',
    async (tool) => {
      expect(await metaOf(tool, { runId: 'no-such-run' })).toEqual({
        isError: true,
        code: 'JOB_RUN_NOT_FOUND',
        text: expect.stringMatching(/^Run "no-such-run" not found\nTo fix: /),
      });
    },
  );

  it('register_job answers a taken name with JOB_ALREADY_EXISTS', async () => {
    expect(await metaOf('register_job', { name: 'report', script: 'return 1;' })).toEqual({
      isError: true,
      code: 'JOB_ALREADY_EXISTS',
      text: expect.stringMatching(/^Job "report" already exists/),
    });
  });

  it('register_workflow answers a taken name with JOB_ALREADY_EXISTS', async () => {
    expect(await metaOf('register_workflow', { name: 'nightly', steps: [{ id: 'run', jobName: 'report' }] })).toEqual({
      isError: true,
      code: 'JOB_ALREADY_EXISTS',
      text: expect.stringMatching(/^Workflow "nightly" already exists/),
    });
  });

  it('remove_job and remove_workflow answer an entry declared in code with INVALID_INPUT', async () => {
    expect(await metaOf('remove_job', { name: 'report' })).toEqual({
      isError: true,
      code: 'INVALID_INPUT',
      text: 'Job "report" is not a dynamic job and cannot be removed',
    });
    expect(await metaOf('remove_workflow', { name: 'nightly' })).toEqual({
      isError: true,
      code: 'INVALID_INPUT',
      text: 'Workflow "nightly" is not dynamic and cannot be removed',
    });
  });
});
