/**
 * E2E: a 2026-07-28 client without a signed-in user is a new anonymous caller on each request, so the run it starts is
 * read with the run token the start answered. Without it, the run reads as not found.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Run tokens for a 2026-07-28 anonymous client E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-jobs/src/main.run-record.ts',
    project: 'demo-e2e-jobs',
    publicMode: true,
    protocolVersion: '2026-07-28',
  });

  test('reads a job run with its token, and not without it', async ({ mcp }) => {
    const started = await mcp.tools.call('execute_job', { name: 'quick' });
    expect(started).toBeSuccessful();
    const { runId, runToken } = started.json<{ runId: string; runToken: string }>();
    expect(runToken).toMatch(/^frun_/);

    const read = await mcp.tools.call('get_job_status', { runId, runToken });
    expect(read).toBeSuccessful();
    expect(read.json()).toMatchObject({ runId, jobName: 'quick', state: 'completed' });

    const refused = await mcp.tools.call('get_job_status', { runId });
    expect(refused).toBeError();
    expect(refused).toHaveTextContent('not found');
  });

  test('reads a workflow run with its token', async ({ mcp }) => {
    const started = await mcp.tools.call('execute_workflow', { name: 'nightly' });
    const { runId, runToken } = started.json<{ runId: string; runToken: string }>();

    const read = await mcp.tools.call('get_workflow_status', { runId, runToken });
    expect(read).toBeSuccessful();
    expect(read.json()).toMatchObject({ runId, workflowName: 'nightly-v2' });
    expect(await mcp.tools.call('get_workflow_status', { runId, runToken: `${runToken}x` })).toBeError();
  });
});
