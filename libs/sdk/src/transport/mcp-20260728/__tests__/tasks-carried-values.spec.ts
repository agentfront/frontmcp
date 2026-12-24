/**
 * A task that asks for input keeps what its request carries to the retry (`MrtrExchange.carry`), as a `requestState`
 * does for a request without a task: the run `tasks/update` resumes reads it, and the client never sees it.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';

const TASKS = { extensions: { 'io.modelcontextprotocol/tasks': {} }, elicitation: { form: {} } };
const HEADERS = { authorization: 'Bearer sk-tasks-carried-0001' };
const VALUE_NAME = 'spec.rounds';

/** How many requests, or tasks, said that they are over. */
let ended = 0;

/** Asks twice, and carries how many times it ran. */
@Tool({ name: 'count_rounds', inputSchema: {}, execution: { taskSupport: 'optional' } })
class CountRoundsTool extends ToolContext {
  async execute() {
    const exchange = this.tryGetContext()?.getMrtrExchange();
    const seen = exchange?.carried?.(VALUE_NAME) ?? '';
    exchange?.carry?.(VALUE_NAME, `${seen}x`);
    exchange?.beforeEnd?.(async () => (ended += 1));
    await this.elicit('First question?', z.object({ ok: z.boolean() }));
    await this.elicit('Second question?', z.object({ ok: z.boolean() }));
    return { seen };
  }
}

/** Asks, while a part of its work that ends later carries what it did. */
@Tool({ name: 'ask_beside_work', inputSchema: {}, execution: { taskSupport: 'optional' } })
class AskBesideWorkTool extends ToolContext {
  async execute() {
    const exchange = this.tryGetContext()?.getMrtrExchange();
    const seen = exchange?.carried?.(VALUE_NAME) ?? '';
    exchange?.beforeAsking?.(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      exchange.carry?.(VALUE_NAME, 'worked');
    });
    exchange?.beforeEnd?.(async () => (ended += 1));
    await this.elicit('First question?', z.object({ ok: z.boolean() }));
    return { seen };
  }
}

@App({ id: 'rounds', name: 'Rounds', tools: [CountRoundsTool, AskBesideWorkTool] })
class RoundsApp {}

interface TaskWire {
  taskId?: string;
  status?: string;
  inputRequests?: Record<string, unknown>;
  result?: { structuredContent?: unknown };
}

describe('the values a task carries over its requests for input', () => {
  let server: TestFetchServer;
  const send = async (method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = TASKS) =>
    (await rpc20260728(server.handler, method, params, { capabilities, headers: HEADERS })).message?.result;

  async function settledTask(taskId: string, answered: ReadonlySet<string>): Promise<TaskWire> {
    const deadline = Date.now() + 10_000;
    let task: TaskWire = {};
    while (Date.now() < deadline) {
      task = (await send('tasks/get', { taskId })) as TaskWire;
      const asksAnew = Object.keys(task.inputRequests ?? {}).some((key) => !answered.has(key));
      if (task.status === 'completed' || (task.status === 'input_required' && asksAnew)) return task;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`task never settled: ${JSON.stringify(task)}`);
  }

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'tasks-carried-values', version: '1.0.0' },
      apps: [RoundsApp],
      auth: { mode: 'static', tokens: ['sk-tasks-carried-0001'] },
      elicitation: { enabled: true },
      tasks: { enabled: true, defaultTtlMs: 60_000, defaultPollIntervalMs: 20 },
    });
  });

  it.each([
    ['count_rounds', 2, 'xx'],
    ['ask_beside_work', 1, 'worked'],
  ])('reach each run of the task %s, and are not in what the client gets', async (name, rounds, seen) => {
    const created = (await send('tools/call', { name, arguments: {} })) as { task?: TaskWire };
    const taskId = created.task?.taskId;
    if (!taskId) throw new Error(`no task was created: ${JSON.stringify(created)}`);

    ended = 0;
    const answered = new Set<string>();
    let task = await settledTask(taskId, answered);
    for (let round = 0; round < rounds; round++) {
      expect([task.status, ended]).toEqual(['input_required', 0]);
      expect(JSON.stringify(task)).not.toContain(VALUE_NAME);
      const keys = Object.keys(task.inputRequests ?? {});
      keys.forEach((key) => answered.add(key));
      const accept = { action: 'accept', content: { ok: true } };
      await send('tasks/update', { taskId, inputResponses: Object.fromEntries(keys.map((key) => [key, accept])) });
      task = await settledTask(taskId, answered);
    }

    expect(task.status).toBe('completed');
    expect(task.result?.structuredContent).toEqual({ seen });
    expect(ended).toBe(1);
  });

  it('are in the answer to a request without a task, too', async () => {
    const call = { name: 'ask_beside_work', arguments: {} };
    const withoutTasks = { elicitation: TASKS.elicitation };
    ended = 0;
    const asked = (await send('tools/call', call, withoutTasks)) as { requestState?: string };
    expect(ended).toBe(0);
    const inputResponses = { 'elicitation-1': { action: 'accept', content: { ok: true } } };

    const retry = { ...call, requestState: asked.requestState, inputResponses };
    const answered = (await send('tools/call', retry, withoutTasks)) as TaskWire['result'];

    expect(answered?.structuredContent).toEqual({ seen: 'worked' });
    expect(ended).toBe(1);
  });
});
