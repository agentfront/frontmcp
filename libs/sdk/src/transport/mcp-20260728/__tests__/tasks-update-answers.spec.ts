/** The shape of the answers a `tasks/update` carries: the one of `inputResponses` in every 2026-07-28 request. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';

const KEY = 'sk-tasks-update-0001';
const TASKS_EXT = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
const auth = { authorization: `Bearer ${KEY}` };

@Tool({ name: 'ask', inputSchema: {}, execution: { taskSupport: 'optional' } })
class AskTool extends ToolContext {
  async execute() {
    const { status } = await this.elicit('Go on?', z.object({ ok: z.boolean() }));
    return { status };
  }
}

@App({ id: 'questions', name: 'Questions', tools: [AskTool] })
class QuestionsApp {}

interface TaskWire {
  status?: string;
  inputRequests?: Record<string, unknown>;
  result?: unknown;
}

/** A task that waits for the answer to its question, and the key of that question. */
async function pausedTask(server: TestFetchServer): Promise<{ taskId: string; key: string }> {
  const capabilities = { ...TASKS_EXT, elicitation: { form: {} } };
  const created = await rpc20260728(
    server.handler,
    'tools/call',
    { name: 'ask', arguments: {} },
    { capabilities, headers: auth },
  );
  const { taskId } = created.message?.result as { taskId: string };
  const { inputRequests } = await settledTask(server, taskId);
  return { taskId, key: Object.keys(inputRequests ?? {})[0] };
}

async function settledTask(server: TestFetchServer, taskId: string): Promise<TaskWire> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const answer = await rpc20260728(
      server.handler,
      'tasks/get',
      { taskId },
      { capabilities: TASKS_EXT, headers: auth },
    );
    const task = (answer.message?.result ?? {}) as TaskWire;
    if (task.status !== 'working') return task;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the task did not settle');
}

const update = (server: TestFetchServer, taskId: string, inputResponses: unknown) =>
  rpc20260728(server.handler, 'tasks/update', { taskId, inputResponses }, { capabilities: TASKS_EXT, headers: auth });

describe('tasks/update', () => {
  it('takes one object per question, and answers -32602 naming any other', async () => {
    const server = await createTestFetchServer({
      info: { name: 'tasks-update-answers', version: '1.0.0' },
      apps: [QuestionsApp],
      auth: { mode: 'static', tokens: [KEY] },
      elicitation: { enabled: true },
      tasks: { enabled: true, defaultTtlMs: 60_000, defaultPollIntervalMs: 20 },
    });
    const { taskId, key } = await pausedTask(server);

    const { message } = await update(server, taskId, { [key]: 'yes' });
    expect(message.error).toMatchObject({
      code: -32602,
      message: expect.stringContaining(`params.inputResponses.${key}`),
      data: { code: 'INVALID_REQUEST_PARAMS' },
    });
    expect((await settledTask(server, taskId)).status).toBe('input_required');

    const taken = await update(server, taskId, { [key]: { action: 'accept', content: { ok: true } } });
    expect(taken.message.error).toBeUndefined();
    expect(JSON.stringify((await settledTask(server, taskId)).result)).toContain('accept');
  });
});
