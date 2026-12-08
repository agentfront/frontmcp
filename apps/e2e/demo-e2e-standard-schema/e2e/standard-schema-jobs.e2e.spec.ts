/**
 * #1627: a job declared with Valibot and a workflow declared with ArkType list their JSON Schema, run with valid
 * input, and answer invalid input with INVALID_INPUT and the issue paths. A job's output schema may validate
 * asynchronously.
 */
import { expect, test } from '@frontmcp/testing';

function issuePathsOf(text: string): unknown[] {
  const details = text.slice(text.indexOf('Details: ') + 'Details: '.length);
  return (JSON.parse(details) as Array<{ path: unknown[] }>).map(({ path }) => path);
}

test.describe('Standard Schema jobs and workflows', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standard-schema/src/main.ts',
    project: 'demo-e2e-standard-schema',
    publicMode: true,
  });

  test('list_jobs lists the JSON Schema of a Valibot input', async ({ mcp }) => {
    const listed = await mcp.tools.call('list_jobs', {});
    const job = listed.json<{ jobs: Array<{ name: string; inputSchema: unknown }> }>().jobs[0];

    expect(job.name).toBe('scale-forecast');
    expect(job.inputSchema).toMatchObject({
      type: 'object',
      properties: { city: { type: 'string', minLength: 2 }, days: { type: 'number' } },
      required: ['city', 'days'],
    });
  });

  test('a Valibot job runs with valid input and validates its output', async ({ mcp }) => {
    const result = await mcp.tools.call('execute_job', { name: 'scale-forecast', input: { city: 'Paris', days: 2 } });

    expect(result).toBeSuccessful();
    expect(result.json<{ state: string; result: unknown }>()).toMatchObject({
      state: 'completed',
      result: { city: 'Paris', hours: 48 },
    });
  });

  test('a Valibot job answers invalid input with INVALID_INPUT and the issue paths', async ({ mcp }) => {
    const result = await mcp.tools.call('execute_job', { name: 'scale-forecast', input: { city: 'P', days: 'x' } });

    expect(result).toBeError('INVALID_INPUT');
    expect(issuePathsOf(result.text() ?? '')).toEqual([['city'], ['days']]);
  });

  test('a job whose output schema transforms asynchronously completes with the transformed result', async ({ mcp }) => {
    const result = await mcp.tools.call('execute_job', { name: 'round-hours', input: { hours: 20.6 } });

    expect(result).toBeSuccessful();
    expect(result.json<{ state: string; result: unknown }>()).toMatchObject({
      state: 'completed',
      result: { hours: 21 },
    });
  });

  test('a job whose asynchronous output schema refuses its result fails', async ({ mcp }) => {
    const result = await mcp.tools.call('execute_job', { name: 'round-hours', input: {} });

    expect(result).toBeError();
    expect(result.text()).not.toContain('Encountered Promise');
  });

  test('an ArkType workflow passes its parsed input to its steps', async ({ mcp }) => {
    const result = await mcp.tools.call('execute_workflow', { name: 'plan-trip', input: { city: 'Rome', days: 1 } });

    expect(result).toBeSuccessful();
    expect(result.json<{ result: unknown }>().result).toMatchObject({
      state: 'completed',
      stepResults: { scale: { outputs: { city: 'Rome', hours: 24 }, state: 'completed' } },
    });
  });

  test('an ArkType workflow answers invalid input with INVALID_INPUT before the run exists', async ({ mcp }) => {
    const result = await mcp.tools.call('execute_workflow', { name: 'plan-trip', input: { city: 'R' } });

    expect(result).toBeError('INVALID_INPUT');
    expect(issuePathsOf(result.text() ?? '')).toEqual(expect.arrayContaining([['city'], ['days']]));
  });
});
