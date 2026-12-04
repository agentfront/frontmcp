/**
 * E2E: the job and workflow tools answer each refusal with its own code and a public message (#1704). An unknown run
 * is `JOB_RUN_NOT_FOUND` from `get_job_status`, `get_workflow_status` and `cancel_job` alike (1.x: `INVALID_INPUT`,
 * a masked `SERVER_ERROR`, and `JOB_RUN_NOT_FOUND`); a taken name is `JOB_ALREADY_EXISTS` and removing a job declared
 * in code is `INVALID_INPUT` (1.x: plain errors, masked as `SERVER_ERROR` in production).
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

  test('register_job and register_workflow answer a taken name with JOB_ALREADY_EXISTS', async ({ mcp }) => {
    const job = await mcp.tools.call('register_job', { name: 'greet', script: 'return 1;' });
    expect(job).toBeError('JOB_ALREADY_EXISTS');
    expect(job).toHaveTextContent('Job "greet" already exists');

    const workflow = await mcp.tools.call('register_workflow', {
      name: 'greet-and-analyze',
      steps: [{ id: 'one', jobName: 'greet' }],
    });
    expect(workflow).toBeError('JOB_ALREADY_EXISTS');
    expect(workflow).toHaveTextContent('Workflow "greet-and-analyze" already exists');
  });

  test('remove_job and remove_workflow answer an entry declared in code with INVALID_INPUT', async ({ mcp }) => {
    const job = await mcp.tools.call('remove_job', { name: 'greet' });
    expect(job).toBeError('INVALID_INPUT');
    expect(job).toHaveTextContent('Job "greet" is not a dynamic job and cannot be removed');

    const workflow = await mcp.tools.call('remove_workflow', { name: 'greet-and-analyze' });
    expect(workflow).toBeError('INVALID_INPUT');
    expect(workflow).toHaveTextContent('Workflow "greet-and-analyze" is not dynamic and cannot be removed');
  });
});
