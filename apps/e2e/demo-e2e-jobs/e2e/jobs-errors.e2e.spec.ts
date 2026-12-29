/**
 * E2E: the job and workflow tools answer each refusal with its own code and a public message (#1704). An unknown run
 * is `JOB_RUN_NOT_FOUND` from `get_job_status`, `get_workflow_status` and `cancel_job` alike (1.x: `INVALID_INPUT`,
 * a masked `SERVER_ERROR`, and `JOB_RUN_NOT_FOUND`); a taken name is `JOB_ALREADY_EXISTS` and removing a workflow
 * declared in code is `INVALID_INPUT` (1.x: plain errors, masked as `SERVER_ERROR` in production). A job given as a
 * script is `SCRIPT_JOB_NOT_SUPPORTED`.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Job and workflow tool errors (#1704)', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-jobs/src/main.ts',
    project: 'demo-e2e-jobs',
    publicMode: true,
    env: { JOBS_ALLOW_DYNAMIC_REGISTRATION: 'true' },
  });

  for (const tool of ['get_job_status', 'get_workflow_status', 'cancel_job']) {
    test(`${tool} answers an unknown run with JOB_RUN_NOT_FOUND`, async ({ mcp }) => {
      const result = await mcp.tools.call(tool, { runId: 'no-such-run' });

      expect(result).toBeError('JOB_RUN_NOT_FOUND');
      expect(result).toHaveTextContent('Run "no-such-run" not found');
      expect(result.raw._meta).toMatchObject({ runId: 'no-such-run', remedy: { say: expect.any(String) } });
    });
  }

  test('register_job refuses a script and names what to use instead, and no tool list offers it', async ({ mcp }) => {
    const job = await mcp.tools.call('register_job', { name: 'injected', script: 'return 1;' });
    expect(job).toBeError('SCRIPT_JOB_NOT_SUPPORTED');
    expect(job).toHaveTextContent('Declare the job as a class with @Job, or run scripts with the CodeCall plugin');

    const { jobs } = (await mcp.tools.call('list_jobs', {})).json<{ jobs: Array<{ name: string }> }>();
    expect(jobs.map(({ name }) => name)).not.toContain('injected');
    expect((await mcp.tools.list()).map(({ name }) => name)).not.toContain('register_job');
  });

  test('register_workflow answers a taken name with JOB_ALREADY_EXISTS', async ({ mcp }) => {
    const workflow = await mcp.tools.call('register_workflow', {
      name: 'greet-and-analyze',
      steps: [{ id: 'one', jobName: 'greet' }],
    });
    expect(workflow).toBeError('JOB_ALREADY_EXISTS');
    expect(workflow).toHaveTextContent('Workflow "greet-and-analyze" already exists');
  });

  test('remove_workflow answers a workflow declared in code with INVALID_INPUT', async ({ mcp }) => {
    const workflow = await mcp.tools.call('remove_workflow', { name: 'greet-and-analyze' });
    expect(workflow).toBeError('INVALID_INPUT');
    expect(workflow).toHaveTextContent('Workflow "greet-and-analyze" is not dynamic and cannot be removed');
  });
});
