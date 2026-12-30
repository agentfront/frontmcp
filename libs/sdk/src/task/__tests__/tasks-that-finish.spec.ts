/** What a 2026-07-28 client sees of a task from its start to its end, over the fetch handler that Vercel calls. */
import 'reflect-metadata';

import { CreateTaskResultSchema, DetailedTaskSchema } from '@modelcontextprotocol/core/ext/tasks';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Job, JobContext, Tool, ToolContext, Workflow, type FrontMcpConfigInput } from '../../common';
import { type JobStateStore } from '../../job/store/job-state.interface';

const KEY = 'sk-tasks-that-finish-0001';
const TASKS = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
const TASKS_AND_INPUT = { ...TASKS, elicitation: { form: {} } };

let finishWork: () => void = () => undefined;
let finished = false;
const work = async () => {
  await new Promise<void>((resolve) => (finishWork = resolve));
  finished = true;
};

@Tool({ name: 'read_pages', inputSchema: {}, execution: { taskSupport: 'optional' } })
class ReadPagesTool extends ToolContext {
  async execute() {
    const told = await this.progress(5, 30, 'reading page 5');
    await work();
    return { told };
  }
}

@Tool({ name: 'merge', inputSchema: {}, execution: { taskSupport: 'optional' } })
class MergeTool extends ToolContext {
  async execute() {
    await this.elicit('Keep the duplicates?', z.object({ keep: z.boolean() }));
    await work();
    return { merged: true };
  }
}

@Tool({ name: 'refuse', inputSchema: {}, execution: { taskSupport: 'optional' } })
class RefuseTool extends ToolContext {
  async execute(): Promise<never> {
    throw new Error('no');
  }
}

@Tool({ name: 'only_as_task', inputSchema: {}, execution: { taskSupport: 'required' } })
class OnlyAsTaskTool extends ToolContext {
  async execute() {
    return { ran: true };
  }
}

@Job({ name: 'index', inputSchema: {}, outputSchema: {} })
class IndexJob extends JobContext {
  async execute() {
    await work();
    return {};
  }
}

@Workflow({ name: 'nightly', steps: [{ id: 'index', jobName: 'index' }] })
class NightlyWorkflow {}

@App({
  id: 'pages',
  name: 'Pages',
  tools: [ReadPagesTool, MergeTool, RefuseTool, OnlyAsTaskTool],
  jobs: [IndexJob],
  workflows: [NightlyWorkflow],
})
class PagesApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'tasks-that-finish', version: '1.0.0' },
  apps: [PagesApp],
  tasks: { enabled: true },
  jobs: { enabled: true },
  elicitation: { enabled: true },
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a task of a signed-in caller', () => {
  let server: TestFetchServer;
  let kept: Promise<unknown>[];

  async function call(method: string, params: Record<string, unknown>, capabilities: object = TASKS_AND_INPUT) {
    const handler: TestFetchServer['handler'] = (request) =>
      server.handler(request, { waitUntil: (promise) => void kept.push(promise) });
    const { message } = await rpc20260728(handler, method, params, {
      capabilities: { ...capabilities },
      headers: { authorization: `Bearer ${KEY}` },
    });
    if (message.error) throw new Error(`${method}: ${message.error.message}`);
    return message.result as Record<string, unknown>;
  }

  async function startTask(name: string): Promise<string> {
    const created = await call('tools/call', { name, arguments: {} });
    return created['taskId'] as string;
  }

  async function taskOnce(taskId: string, isReached: (task: Record<string, unknown>) => boolean) {
    for (let attempt = 0; attempt < 150; attempt++) {
      const task = await call('tasks/get', { taskId });
      if (isReached(task)) return task;
      await pause(20);
    }
    throw new Error(`the task did not get there: ${JSON.stringify(await call('tasks/get', { taskId }))}`);
  }

  /** What the platform was asked to wait for goes on while the work does, and ends after it. */
  async function expectKeptUntilDone() {
    const all = Promise.all(kept).then(() => 'done');
    expect(await Promise.race([all, pause(50).then(() => 'still at work')])).toBe('still at work');
    expect(finished).toBe(false);
    finishWork();
    await all;
    expect(finished).toBe(true);
  }

  beforeAll(async () => {
    server = await createTestFetchServer({ ...config, auth: { mode: 'static', tokens: [KEY] } });
  });

  beforeEach(() => {
    kept = [];
    finished = false;
    finishWork = () => undefined;
  });

  afterAll(async () => {
    await (server.instance.getScopes()[0] as unknown as { dispose?: () => Promise<void> }).dispose?.();
  });

  it('has every answer in the shape of the official schemas', async () => {
    const created = CreateTaskResultSchema.parse(await call('tools/call', { name: 'merge', arguments: {} }));
    const { taskId } = created;
    const asking = DetailedTaskSchema.parse(await taskOnce(taskId, ({ status }) => status === 'input_required'));
    const [key] = Object.keys((asking as { inputRequests: object }).inputRequests);

    const updated = await call('tasks/update', {
      taskId,
      inputResponses: { [key]: { action: 'accept', content: { keep: true } } },
    });
    expect(updated).toEqual({ resultType: 'complete', _meta: expect.any(Object) });
    const working = await taskOnce(taskId, ({ status }) => status === 'working');
    expect(DetailedTaskSchema.parse(working).status).toBe('working');

    expect(await call('tasks/cancel', { taskId })).toEqual({ resultType: 'complete', _meta: expect.any(Object) });
    expect(DetailedTaskSchema.parse(await call('tasks/get', { taskId })).status).toBe('cancelled');
    finishWork();

    const refused = await startTask('refuse');
    const done = await taskOnce(refused, ({ status }) => status !== 'working');
    expect(DetailedTaskSchema.parse(done)).toMatchObject({ status: 'completed', result: { isError: true } });
  });

  it('ignores an answer to what the task does not ask, as SEP-2663 says', async () => {
    const taskId = await startTask('merge');
    await taskOnce(taskId, ({ status }) => status === 'input_required');

    await call('tasks/update', { taskId, inputResponses: { 'never-asked': { action: 'accept' } } });

    expect((await call('tasks/get', { taskId }))['status']).toBe('input_required');
    await call('tasks/cancel', { taskId });
    await call('tasks/update', { taskId, inputResponses: { 'never-asked': { action: 'accept' } } });
    expect((await call('tasks/get', { taskId }))['status']).toBe('cancelled');
  });

  it('is handed to waitUntil until it ends', async () => {
    await startTask('read_pages');
    await expectKeptUntilDone();
  });

  it('is handed to waitUntil again as an answer resumes it', async () => {
    const taskId = await startTask('merge');
    const asking = await taskOnce(taskId, ({ status }) => status === 'input_required');
    await Promise.all(kept.splice(0));

    const [key] = Object.keys(asking['inputRequests'] as object);
    await call('tasks/update', { taskId, inputResponses: { [key]: { action: 'accept', content: { keep: true } } } });

    await expectKeptUntilDone();
  });

  it.each([
    ['execute_job', 'index'],
    ['execute_workflow', 'nightly'],
  ])('hands a background run of %s to waitUntil until it ends, and names its runner', async (name, entry) => {
    const started = await call('tools/call', { name, arguments: { name: entry, input: {}, background: true } });
    const { runId } = started['structuredContent'] as { runId: string };
    const { _jobStateStore: runs } = server.instance.getScopes()[0] as unknown as { _jobStateStore: JobStateStore };
    expect(await runs.getRun(runId)).toMatchObject({ runner: { kind: 'inline', id: expect.any(String) } });

    await expectKeptUntilDone();
  });

  it('tells the progress of its tool in statusMessage', async () => {
    const taskId = await startTask('read_pages');

    const task = await taskOnce(taskId, ({ statusMessage }) => String(statusMessage).startsWith('5'));
    expect(task).toMatchObject({ status: 'working', statusMessage: '5 of 30: reading page 5' });

    finishWork();
    const done = await taskOnce(taskId, ({ status }) => status === 'completed');
    expect(done['result']).toMatchObject({ structuredContent: { told: true } });
    expect(done['statusMessage']).toBeUndefined();
  });
});

describe('a caller without sign-in', () => {
  let server: TestFetchServer;
  const call = async (method: string, params: Record<string, unknown> = {}) =>
    (await rpc20260728(server.handler, method, params, { capabilities: TASKS })).message;

  beforeAll(async () => {
    server = await createTestFetchServer({ ...config, auth: { mode: 'public' } });
  });

  it("gets the tool's result within the call when the tool may run without a task", async () => {
    const answer = await call('tools/call', { name: 'refuse', arguments: {} });

    expect(answer.error).toBeUndefined();
    expect(answer.result).toMatchObject({ resultType: 'complete', isError: true });
  });

  it('is told why its task-augmented call is refused, on protocol 2025-11-25', async () => {
    const response = await server.handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'refuse', arguments: {}, task: { ttl: 60_000 } },
        }),
      }),
    );

    const [, answer] = /(\{"jsonrpc".*\})/.exec(await response.text()) ?? [];
    expect(JSON.parse(answer).error).toMatchObject({
      code: -32602,
      message: expect.stringContaining('Tasks require an authenticated caller or a session'),
    });
  });

  it('is refused task notifications without the tasks extension', async () => {
    const { message } = await rpc20260728(server.handler, 'subscriptions/listen', {
      notifications: { taskIds: ['t'] },
    });

    expect(message.error).toMatchObject({
      code: -32021,
      data: { requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } } },
    });
  });

  it('is offered the tasks extension only by a server that keeps tasks', async () => {
    const extensionsOf = async ({ handler }: TestFetchServer) =>
      ((await rpc20260728(handler, 'server/discover')).message.result?.['capabilities'] as { extensions: object })
        .extensions;
    const without = await createTestFetchServer({ ...config, auth: { mode: 'public' }, tasks: { enabled: false } });

    expect(await extensionsOf(server)).toHaveProperty(['io.modelcontextprotocol/tasks']);
    expect(await extensionsOf(without)).not.toHaveProperty(['io.modelcontextprotocol/tasks']);
  });

  it('is refused a tool that runs only as a task', async () => {
    const answer = await call('tools/call', { name: 'only_as_task', arguments: {} });

    expect(answer.error).toMatchObject({ code: -32602, message: expect.stringContaining('authenticated caller') });
  });
});
