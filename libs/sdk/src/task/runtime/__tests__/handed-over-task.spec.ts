/**
 * Tasks of a Worker: one server takes the calls and hands each task over, another one runs it, as the Durable Object of
 * the run does. Only the task store, a D1 database or a Durable Object, connects the two.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { setWorkerBindings } from '@frontmcp/utils';

import { TestRunHost } from '../../../__test-utils__/helpers/background-run-host.helpers';
import { createTestWorkerBindings } from '../../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { RUN_LIMIT_MS, type HandedOverRun } from '../../../background-run/background-run.types';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { TASKS_CLIENT_CAPABILITY } from '../../../transport/mcp-20260728';
import { StorageTaskStore } from '../../store/storage-task.store';

const ALICE = 'alice-key';
const BOB = 'bob-key';
const MINUTE_MS = 60_000;

interface SeenRun {
  user: unknown;
  token: unknown;
  env: unknown;
  userAgent: unknown;
}

const seenRuns: SeenRun[] = [];
let work: (signal: AbortSignal | undefined) => Promise<string> = async () => 'done';

@Tool({ name: 'export', inputSchema: {}, execution: { taskSupport: 'required' }, rateLimit: { maxRequests: 3 } })
class ExportTool extends ToolContext {
  async execute() {
    const { authInfo, platformEnv, metadata } = this.context;
    seenRuns.push({
      user: authInfo.user?.sub,
      token: authInfo.token,
      env: platformEnv,
      userAgent: metadata.userAgent,
    });
    return { answer: await work(this.signal) };
  }
}

@Tool({ name: 'book', inputSchema: { room: z.string() }, execution: { taskSupport: 'required' } })
class BookTool extends ToolContext {
  async execute({ room }: { room: string }) {
    const answer = await this.elicit(`Book ${room}?`, z.object({ nights: z.number() }));
    return { answer: `${room} for ${(answer.content as { nights: number }).nights}` };
  }
}

@Tool({ name: 'note', inputSchema: {} })
class NoteTool extends ToolContext {
  async execute() {
    return { noted: true };
  }
}

@Tool({ name: 'relay', inputSchema: {}, execution: { taskSupport: 'required' } })
class RelayTool extends ToolContext {
  async execute() {
    return { answer: (await this.callTool('note')).structuredContent };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportTool, BookTool, NoteTool, RelayTool] })
class DeskApp {}

const servers: TestFetchServer[] = [];
let runs: TestRunHost;
let worker: TestFetchServer;

async function startServer(options: Record<string, unknown> = {}): Promise<TestFetchServer> {
  const server = await createTestFetchServer(
    {
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'static', tokens: [ALICE, BOB] },
      elicitation: { enabled: true },
      throttle: { enabled: true, storage: { type: 'cloudflare-d1' } },
      ...options,
    } as FrontMcpConfigInput,
    { backgroundRuns: runs },
  );
  servers.push(server);
  return server;
}

/** A Worker and the server in the objects that run its tasks. */
async function startWorker(options: Record<string, unknown> = {}): Promise<void> {
  const scopes: Scope[] = [];
  runs = new TestRunHost(() => scopes);
  worker = await startServer(options);
  scopes.push(...((await startServer(options)).instance.getScopes() as Scope[]));
}

async function call(method: string, params: Record<string, unknown>, token = ALICE, headers = {}) {
  const { message } = await rpc20260728(worker.handler, method, params, {
    headers: { authorization: `Bearer ${token}`, ...headers },
    capabilities: { ...TASKS_CLIENT_CAPABILITY, elicitation: {} },
  });
  return message;
}

async function startTask(name = 'export', args: Record<string, unknown> = {}, token = ALICE): Promise<string> {
  const { result, error } = await call('tools/call', { name, arguments: args }, token, { 'user-agent': 'desk/1' });
  if (!result) throw new Error(error?.message);
  return (result['task'] as { taskId: string }).taskId;
}

async function taskOf(taskId: string) {
  return (await call('tasks/get', { taskId })).result;
}

/** A tool that runs until its signal stops it, and the moment it began. */
function runUntilStopped() {
  let begin: () => void;
  const begun = new Promise<void>((resolve) => (begin = resolve));
  const stoppedWith: unknown[] = [];
  work = (signal) =>
    new Promise((_, reject) => {
      signal?.addEventListener('abort', () => {
        stoppedWith.push(signal.reason);
        reject(new Error('stopped'));
      });
      begin();
    });
  return { begun, stoppedWith };
}

/** A tool that runs until the test finishes it, and the moment it began. */
function runUntilFinished() {
  let begin: () => void;
  let finish: () => void = () => undefined;
  const begun = new Promise<void>((resolve) => (begin = resolve));
  work = () =>
    new Promise((resolve) => {
      finish = () => resolve('done');
      begin();
    });
  return { begun, finish: () => finish() };
}

const secretBefore = process.env['MCP_SESSION_SECRET'];

beforeEach(() => {
  process.env['MCP_SESSION_SECRET'] = 'handed-over-task-spec-secret-0123456789';
  seenRuns.length = 0;
  work = async () => 'done';
  setWorkerBindings(createTestWorkerBindings());
});

afterEach(async () => {
  jest.restoreAllMocks();
  await disposeServers(servers);
  setWorkerBindings({});
  if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
  else process.env['MCP_SESSION_SECRET'] = secretBefore;
});

describe.each(['cloudflare-d1', 'cloudflare-durable-object'])('a task handed over, its record on %s', (type) => {
  beforeEach(() => startWorker({ tasks: { storage: { type } } }));

  it('runs after the answer of its call, as the caller', async () => {
    const taskId = await startTask();

    expect(seenRuns).toEqual([]);
    expect(await taskOf(taskId)).toMatchObject({ status: 'working' });

    await runs.start();

    expect(seenRuns).toEqual([
      {
        user: expect.stringMatching(/^static:/),
        token: '',
        env: { name: 'the env of the object' },
        userAgent: 'desk/1',
      },
    ]);
    expect(await taskOf(taskId)).toMatchObject({
      status: 'completed',
      result: { structuredContent: { answer: 'done' } },
    });
  });

  it('is found by its owner only', async () => {
    const taskId = await startTask();
    await runs.start();

    for (const method of ['tasks/get', 'tasks/cancel']) {
      expect((await call(method, { taskId }, BOB)).error).toMatchObject({ code: -32602 });
    }
  });

  it('does not run when it was cancelled before its start', async () => {
    const taskId = await startTask();
    await call('tasks/cancel', { taskId });

    await runs.start();

    expect(seenRuns).toEqual([]);
    expect(await taskOf(taskId)).toMatchObject({ status: 'cancelled' });
  });

  it('is stopped by a cancel while it runs', async () => {
    const { begun, stoppedWith } = runUntilStopped();
    const taskId = await startTask();
    const run = runs.start();
    await begun;

    await call('tasks/cancel', { taskId });
    await run;

    expect(stoppedWith).toEqual(['tasks/cancel']);
    expect(await taskOf(taskId)).toMatchObject({ status: 'cancelled' });
  });

  it('runs once, however often it is started', async () => {
    const taskId = await startTask();
    await runs.start();
    await runs.start();
    await runs.startAgain();

    expect(seenRuns).toHaveLength(1);
    expect(await taskOf(taskId)).toMatchObject({ status: 'completed' });
  });

  it('fails, and does not run again, when the platform ended its run', async () => {
    const { begun } = runUntilStopped();
    const taskId = await startTask();
    const endedRun = runs.start();
    await begun;

    await runs.startAgain();

    expect(seenRuns).toHaveLength(1);
    expect(await taskOf(taskId)).toMatchObject({
      status: 'failed',
      statusMessage: 'The platform ended the run before it finished. The task is not run again.',
    });
    await runs.lookAgain(runs.last());
    await endedRun;
  });

  it('waits for the input of its client without a run, and goes on in a new one', async () => {
    const taskId = await startTask('book', { room: 'Cedar' });
    const [first] = runs.handedOver;
    await runs.start(first);
    const waiting = await taskOf(taskId);
    expect(waiting).toMatchObject({ status: 'input_required' });
    const [key] = Object.keys(waiting?.['inputRequests'] as object);
    const answerWith = (nights: number) =>
      call('tasks/update', { taskId, inputResponses: { [key]: { action: 'accept', content: { nights } } } });

    // Sent twice at once: one goes on from its answer, the other changes nothing
    await Promise.all([answerWith(2), answerWith(2)]);
    await answerWith(5);
    expect(runs.handedOver.map(({ handOver }) => handOver)).toEqual([1, 2]);

    await runs.start(first);
    expect(await taskOf(taskId)).toMatchObject({ status: 'working' });

    await runs.start();
    expect(await taskOf(taskId)).toMatchObject({
      status: 'completed',
      result: { structuredContent: { answer: 'Cedar for 2' } },
    });
  });

  it('tells the host each state its record takes', async () => {
    const taskId = await startTask();
    await runs.start();

    expect(runs.changes).toEqual([
      { kind: 'task', runId: taskId, owner: expect.any(String), state: 'working' },
      { kind: 'task', runId: taskId, owner: expect.any(String), state: 'completed' },
    ]);
  });
});

describe('a task of an older client', () => {
  it('fails with a clear error when its tool asks for input, which nobody could answer', async () => {
    await startWorker({ tasks: { storage: { type: 'cloudflare-d1' } } });
    const scope = worker.instance.getScopes()[0] as Scope;
    const { task } = (await scope.runFlowForOutput('tools:call-tool', {
      request: { method: 'tools/call', params: { name: 'book', arguments: { room: 'Cedar' }, task: {} } },
      ctx: { authInfo: { sessionId: 'older-session', token: '', clientId: 'desk', scopes: [] } },
    })) as unknown as { task: { taskId: string } };

    await runs.start();

    const record = await scope.taskStore?.get(task.taskId, 'older-session');
    expect(record).toMatchObject({ status: 'failed' });
    expect(record?.outcome).toMatchObject({
      data: {
        _meta: { code: 'ELICITATION_NOT_SUPPORTED' },
        content: [{ text: expect.stringMatching(/only clients on MCP 2026-07-28/) }],
      },
    });
  });
});

describe('the access token of a caller', () => {
  let issuer: TestJwtIssuer;

  beforeEach(async () => {
    issuer = await createTestJwtIssuer('https://idp.example.com');
    await startWorker({
      tasks: { storage: { type: 'cloudflare-d1' } },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        expectedAudience: 'desk',
        providerConfig: { jwks: issuer.jwks },
      },
    });
  });

  it('reaches the tool, and is neither in the record nor readable in what is handed over', async () => {
    const token = await issuer.sign({ aud: 'desk' }, 'nour');
    await startTask('export', {}, token);
    const { runId, owner } = runs.last();
    const scope = worker.instance.getScopes()[0] as Scope;
    const kept = JSON.stringify([runs.last(), await scope.taskStore?.get(runId, owner)]);

    await runs.start();

    expect(seenRuns).toEqual([expect.objectContaining({ user: 'nour', token })]);
    for (const part of token.split('.').slice(1)) expect(kept).not.toContain(part);
  });

  it('is not used after it expired: the task does not start', async () => {
    const token = await issuer.sign({ aud: 'desk', exp: Math.floor(Date.now() / 1000) + 60 }, 'nour', { exp: false });
    await startTask('export', {}, token);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + MINUTE_MS);

    await runs.start();

    expect(seenRuns).toEqual([]);
    expect(runs.changes.map(({ state }) => state)).toEqual(['working', 'failed']);
  });
});

describe('the start of a task handed over', () => {
  const storage = { type: 'cloudflare-d1' };
  const didNotStart = { status: 'failed', statusMessage: 'The task did not start.' };

  beforeEach(() => startWorker({ tasks: { storage } }));

  it('is refused after its time', async () => {
    const taskId = await startTask();
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 5 * MINUTE_MS);

    await runs.start();

    expect(seenRuns).toEqual([]);
    expect(await taskOf(taskId)).toMatchObject(didNotStart);
  });

  it('is refused once MCP_SESSION_SECRET is another one', async () => {
    const taskId = await startTask();
    process.env['MCP_SESSION_SECRET'] = 'the-secret-after-a-change-0123456789-012';

    await runs.start();

    expect(seenRuns).toEqual([]);
    expect(await taskOf(taskId)).toMatchObject(didNotStart);
  });

  it('is refused for a run in the form of another version', async () => {
    const taskId = await startTask();

    await runs.start({ ...runs.last(), version: 2 } as never);

    expect(seenRuns).toEqual([]);
    expect(await taskOf(taskId)).toMatchObject(didNotStart);
  });

  it('counts when its object took the run and the answer was lost', async () => {
    jest.spyOn(runs, 'handOver').mockImplementation(async (run) => {
      await runs.start(run);
      throw new Error('Network connection lost');
    });

    const taskId = await startTask();

    expect(seenRuns).toHaveLength(1);
    expect(await taskOf(taskId)).toMatchObject({ status: 'completed' });
  });

  it('counts as well while its tool still runs when both answers are lost', async () => {
    const { begun, finish } = runUntilFinished();
    let running: Promise<void> | undefined;
    jest.spyOn(runs, 'handOver').mockImplementation(async (run) => {
      running = runs.start(run);
      await begun;
      throw new Error('Network connection lost');
    });

    const taskId = await startTask();
    expect(await taskOf(taskId)).toMatchObject({ status: 'working' });
    finish();
    await running;

    expect(await taskOf(taskId)).toMatchObject({ status: 'completed' });
  });

  it('comes no more once its caller was told that the task did not start', async () => {
    let run: HandedOverRun | undefined;
    jest.spyOn(runs, 'handOver').mockImplementation(async (handedOver) => {
      run = handedOver;
      throw new Error('Network connection lost');
    });
    await expect(startTask()).rejects.toThrow();

    await runs.start(run);

    expect(seenRuns).toEqual([]);
  });

  it.each([
    ['an endpoint the server no longer has', { scopeId: 'gone' }],
    ['a server of another name', { server: 'other-desk' }],
  ])('is refused for %s, and changes no task', async (_, changed) => {
    const taskId = await startTask();

    await runs.start({ ...runs.last(), ...changed });

    expect(seenRuns).toEqual([]);
    expect(await taskOf(taskId)).toMatchObject({ status: 'working' });
  });

  it('is on the server that took the call: another one with the same store has none of its tasks', async () => {
    const taskId = await startTask();
    const other = await startServer({ info: { name: 'other-desk', version: '1.0.0' }, tasks: { storage } });

    const { message } = await rpc20260728(
      other.handler,
      'tasks/get',
      { taskId },
      { headers: { authorization: `Bearer ${ALICE}` }, capabilities: TASKS_CLIENT_CAPABILITY },
    );

    expect(message.error).toMatchObject({ code: -32602 });
  });

  it('is refused by a reader once it is past its time, and the run that comes late does nothing', async () => {
    const taskId = await startTask();
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 5 * MINUTE_MS);
    expect(await taskOf(taskId)).toMatchObject({ status: 'working' });
    clock.mockReturnValue(now + 6 * MINUTE_MS + 1);
    expect(await taskOf(taskId)).toMatchObject(didNotStart);

    clock.mockReturnValue(now);
    await runs.start();

    expect(seenRuns).toEqual([]);
    expect(await taskOf(taskId)).toMatchObject(didNotStart);
  });
});

describe('the end of a task handed over', () => {
  const storage = { type: 'cloudflare-d1' };

  it('is written by a reader when its run is past its time, and the late run writes nothing', async () => {
    await startWorker({ tasks: { storage } });
    let finish: (answer: string) => void = () => undefined;
    let begin: () => void = () => undefined;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    work = () =>
      new Promise((resolve) => {
        finish = resolve;
        begin();
      });
    const taskId = await startTask();
    const run = runs.start();
    await begun;
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 17 * MINUTE_MS);
    const failed = await taskOf(taskId);
    expect(failed).toMatchObject({ status: 'failed' });
    clock.mockRestore();

    finish('too late');
    await run;

    expect(await taskOf(taskId)).toEqual(failed);
    expect(runs.changes.map(({ state }) => state)).toEqual(['working', 'failed']);
  });

  it('is not written by an earlier run that lost the answer of the store as it paused', async () => {
    await startWorker({ tasks: { storage } });
    const update = StorageTaskStore.prototype.update;
    let isAnswered = false;
    jest.spyOn(StorageTaskStore.prototype, 'update').mockImplementation(async function (
      this: StorageTaskStore,
      ...args: Parameters<StorageTaskStore['update']>
    ) {
      const updated = await update.apply(this, args);
      const [taskId, , { status, inputRequests }] = args;
      if (status !== 'input_required' || isAnswered) return updated;
      isAnswered = true;
      const [key] = Object.keys(inputRequests ?? {});
      await call('tasks/update', { taskId, inputResponses: { [key]: { action: 'accept', content: { nights: 2 } } } });
      throw new Error('Network connection lost');
    });
    const taskId = await startTask('book', { room: 'Cedar' });

    await runs.start();
    expect(await taskOf(taskId)).toMatchObject({ status: 'working' });
    await runs.start();

    expect(await taskOf(taskId)).toMatchObject({
      status: 'completed',
      result: { structuredContent: { answer: 'Cedar for 2' } },
    });
  });

  it('comes at the time limit, which stops the tool', async () => {
    await startWorker({ tasks: { storage } });
    const { stoppedWith } = runUntilStopped();
    const taskId = await startTask();

    await runs.start(runs.last(), Date.now() - RUN_LIMIT_MS + 200);

    expect(stoppedWith).toEqual(['time limit']);
    expect(await taskOf(taskId)).toMatchObject({
      status: 'failed',
      statusMessage: 'The task was stopped after 14 minutes, the longest it may run here.',
    });
  });

  it('is failed with a code when the store takes no result of its size', async () => {
    const bindings = createTestWorkerBindings();
    const database = bindings['FRONTMCP_DB'] as { prepare(sql: string): { bind(...values: unknown[]): unknown } };
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        if (values.some((value) => String(value).length > 20_000)) throw new Error('string or blob too big');
        return bind(...values);
      };
      return statement;
    };
    setWorkerBindings(bindings);
    await startWorker({ tasks: { storage } });
    work = async () => 'x'.repeat(30_000);
    const taskId = await startTask();

    await runs.start();

    expect(await taskOf(taskId)).toMatchObject({
      status: 'failed',
      statusMessage: expect.stringContaining('its result could not be kept'),
    });
    expect(seenRuns).toHaveLength(1);
  });
});

describe('what a call needs before its task is handed over', () => {
  const storage = { type: 'cloudflare-d1' };

  it('is within the rate limit, counted once for the call and its run', async () => {
    await startWorker({ tasks: { storage } });
    for (let started = 0; started < 3; started++) {
      await startTask();
      await runs.start();
    }

    const refused = await call('tools/call', { name: 'export', arguments: {} });

    expect(refused.result).toMatchObject({ isError: true, _meta: { code: 'RATE_LIMIT_EXCEEDED' } });
    expect(seenRuns).toHaveLength(3);
    expect(runs.handedOver).toHaveLength(3);
  });

  it('is within the tasks its caller may have at once', async () => {
    await startWorker({ tasks: { storage, maxConcurrentPerSession: 1 } });
    await startTask();

    const refused = await call('tools/call', { name: 'export', arguments: {} });

    expect(refused.result).toMatchObject({ isError: true, _meta: { code: 'TASK_CONCURRENCY_LIMIT' } });
    expect(runs.handedOver).toHaveLength(1);
  });

  it('is not held up by tasks whose runs never started', async () => {
    await startWorker({ tasks: { storage, maxConcurrentPerSession: 2 } });
    await startTask('relay');
    await startTask('relay');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 7 * MINUTE_MS);

    await startTask('relay');
    await startTask('relay');

    expect(runs.handedOver).toHaveLength(4);
    const refused = await call('tools/call', { name: 'relay', arguments: {} });
    expect(refused.result).toMatchObject({ isError: true, _meta: { code: 'TASK_CONCURRENCY_LIMIT' } });
  });

  it('is within the limit of all requests, which the tools its run calls are not counted against', async () => {
    const throttle = { enabled: true, storage, global: { maxRequests: 1, windowMs: MINUTE_MS } };
    await startWorker({ tasks: { storage }, throttle });
    const taskId = await startTask('relay');

    await runs.start();

    const scope = worker.instance.getScopes()[0] as Scope;
    const record = await scope.taskStore?.get(taskId, runs.last().owner);
    expect(record).toMatchObject({
      status: 'completed',
      outcome: { data: { structuredContent: { answer: { noted: true } } } },
    });
  });

  it('is a caller that fits: a larger one leaves no task', async () => {
    await startWorker({ tasks: { storage } });

    const refused = await call('tools/call', { name: 'export', arguments: {} }, ALICE, {
      'user-agent': 'a'.repeat(300_000),
    });

    expect(refused.result).toMatchObject({ isError: true, _meta: { code: 'BACKGROUND_RUN_TOO_LARGE' } });
    expect(runs.handedOver).toEqual([]);
    expect(runs.changes).toEqual([]);
  });

  it('is MCP_SESSION_SECRET, also outside production: the server does not start without it', async () => {
    delete process.env['MCP_SESSION_SECRET'];

    await expect(startWorker({ tasks: { storage } })).rejects.toMatchObject({ code: 'SESSION_SECRET_REQUIRED' });
  });
});
