/**
 * #1750: a task cancelled while its tool pauses for input stays cancelled. The runner's write of `input_required` is
 * conditional on the task still running, so it loses to the cancel: the task never pauses, `tasks/update` cannot
 * resume it, and its concurrency slot is released once.
 */
import { expect, test } from '@frontmcp/testing';

import { mcpStatelessFetch, type TaskWire } from './helpers/mcp-stateless-client';

const JWT_SECRET = 'protocol-2026-task-cancel-e2e-secret-0123456789';
const TASKS = { extensions: { 'io.modelcontextprotocol/tasks': {} }, elicitation: { form: {} } };

interface JsonRpcAnswer {
  result?: { task?: { taskId: string } } & Record<string, unknown>;
  error?: { message: string };
}

type Call = (
  method: string,
  params: Record<string, unknown>,
  capabilities?: Record<string, unknown>,
) => Promise<JsonRpcAnswer>;

function caller(baseUrl: string, token: string): Call {
  let id = 0;
  return async (method, params, capabilities = TASKS) =>
    (
      await mcpStatelessFetch(baseUrl, {
        method,
        id: ++id,
        params,
        clientCapabilities: capabilities,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function statusAfter(call: Call, taskId: string, waitMs: number): Promise<TaskWire> {
  await pause(waitMs);
  return (await call('tasks/get', { taskId })).result as unknown as TaskWire;
}

/** The runs of `ask-after-cancel` so far, once at least one has reached its question. */
async function runsOnceAsked(call: Call): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const runs = JSON.stringify((await call('tools/call', { name: 'cancel-probe-runs', arguments: {} }, {})).result);
    if (!runs.includes('"runs":0')) return runs;
    await pause(50);
  }
  throw new Error('ask-after-cancel never reached its question');
}

test.describe('a task cancelled while it pauses for input', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-protocol-20260728/src/main-task-cancel.ts',
    project: 'demo-e2e-protocol-20260728',
    env: { JWT_SECRET },
  });

  test('stays cancelled, cannot be resumed, and frees its one slot once', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-cancel-race', scopes: ['anonymous'] });
    const call = caller(server.info.baseUrl, token);

    const created = await call('tools/call', { name: 'ask-after-cancel', arguments: {} });
    const taskId = created.result?.task?.taskId as string;
    expect((await call('tasks/cancel', { taskId })).error).toBeUndefined();

    expect(await runsOnceAsked(call)).toContain('"runs":1');
    expect(await statusAfter(call, taskId, 300)).toMatchObject({ status: 'cancelled' });

    const update = await call('tasks/update', {
      taskId,
      inputResponses: { 'elicitation-1': { action: 'accept', content: { wanted: true } } },
    });
    expect(update.error?.message).toContain('not awaiting input');
    expect(await statusAfter(call, taskId, 300)).toMatchObject({ status: 'cancelled' });
    expect(await runsOnceAsked(call)).toContain('"runs":1');

    const next = await call('tools/call', { name: 'ask-after-cancel', arguments: { maxMs: 5_000 } });
    expect(next.result?.task?.taskId).toEqual(expect.any(String));
    const overLimit = await call('tools/call', { name: 'ask-after-cancel', arguments: { maxMs: 5_000 } });
    expect(overLimit.result?.task).toBeUndefined();
    expect(JSON.stringify(overLimit)).toContain('TASK_CONCURRENCY_LIMIT');
    await call('tasks/cancel', { taskId: next.result?.task?.taskId });
  });
});
