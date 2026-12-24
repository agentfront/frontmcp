import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, FlowHooksOf, Plugin, Tool, ToolContext } from '../../../common';
import { FrontMcpContextStorage } from '../../../context/frontmcp-context-storage';
import {
  InternalMcpError,
  TaskNotFoundError,
  TaskUpdateRefusedError,
  WorkloadEntryDisabledError,
} from '../../../errors';
import { type Scope } from '../../../scope/scope.instance';
import { type TaskRecord } from '../../task.types';

const OWNER = 'principal:owner-a';
const OTHER_OWNER = 'principal:owner-b';
const TasksUpdateHook = FlowHooksOf('tasks:update');

/** Every stage a hook saw before the flow ran it, with the session that asked. */
const stagesSeenByHooks: Array<{ stage: string; sessionId: string | undefined }> = [];

type HookContext = { state: { authInfo?: { sessionId?: string } } };

@Plugin({ name: 'tasks-update-audit' })
class TasksUpdateAuditPlugin {
  @TasksUpdateHook.Will('findOwnedTask')
  beforeOwnerCheck(ctx: HookContext) {
    stagesSeenByHooks.push({ stage: 'findOwnedTask', sessionId: ctx.state.authInfo?.sessionId });
  }

  @TasksUpdateHook.Will('checkOwnerLive')
  beforeLivenessCheck(ctx: HookContext) {
    stagesSeenByHooks.push({ stage: 'checkOwnerLive', sessionId: ctx.state.authInfo?.sessionId });
  }
}

@Tool({ name: 'needs_input', inputSchema: {}, execution: { taskSupport: 'optional' } })
class NeedsInputTool extends ToolContext {
  async execute() {
    return { done: true };
  }
}

@App({ id: 'approvals', name: 'Approvals', tools: [NeedsInputTool] })
class ApprovalsApp {}

function parkedTask(taskId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId,
    sessionId: OWNER,
    status: 'input_required',
    statusMessage: 'Waiting for approval.',
    createdAt: '2026-12-18T00:00:00.000Z',
    lastUpdatedAt: '2026-12-18T00:00:00.000Z',
    ttlMs: 60_000,
    expiresAt: Date.now() + 60_000,
    request: { method: 'tools/call', params: { name: 'needs_input' } },
    inputRequests: { approve: { method: 'elicitation/create', params: {} } },
    inputResponses: { earlier: { action: 'accept' } },
    ...overrides,
  };
}

describe('tasks:update flow', () => {
  let server: TestFetchServer;
  let scope: Scope;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'tasks-update-flow', version: '1.0.0' },
      apps: [ApprovalsApp],
      plugins: [TasksUpdateAuditPlugin],
      auth: { mode: 'public' },
      tasks: { enabled: true, defaultTtlMs: 60_000 },
    });
    scope = server.instance.getScopes()[0] as Scope;
  });

  beforeEach(() => {
    stagesSeenByHooks.length = 0;
  });

  async function storeTask(record: TaskRecord): Promise<void> {
    if (!scope.taskStore) throw new Error('the scope has no task store');
    await scope.taskStore.create(record);
  }

  async function runUpdate(params: { taskId: string; inputResponses: unknown }, ctx: Record<string, unknown>) {
    const contextStorage = scope.providers.get(FrontMcpContextStorage);
    return contextStorage.run({ sessionId: 'tasks-update-request', scopeId: scope.id }, () =>
      scope.runFlowForOutput('tasks:update', { request: { method: 'tasks/update', params }, ctx }),
    );
  }

  async function continueAs(
    authInfo: Record<string, unknown>,
    taskId: string,
    resume = jest.fn(async () => undefined),
  ) {
    return runUpdate({ taskId, inputResponses: { approve: { action: 'accept' } } }, { authInfo, resume });
  }

  it("merges the owner's answers, moves the task to working and resumes it", async () => {
    await storeTask(parkedTask('task-owned'));
    const resume = jest.fn(async () => undefined);

    await expect(continueAs({ sessionId: OWNER }, 'task-owned', resume)).resolves.toEqual({});

    const stored = await scope.taskStore?.get('task-owned', OWNER);
    expect(stored).toMatchObject({
      status: 'working',
      inputResponses: { earlier: { action: 'accept' }, approve: { action: 'accept' } },
    });
    expect(stored?.inputRequests).toBeUndefined();
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-owned', status: 'working' }));
  });

  it('forgets the worker that paused the task, so the resumed task is not taken for one whose worker died', async () => {
    await storeTask(parkedTask('task-worker', { executor: { host: 'cli', pid: 999_999 } }));

    await continueAs({ sessionId: OWNER }, 'task-worker');

    const stored = await scope.taskStore?.get('task-worker', OWNER);
    expect(stored).toMatchObject({ status: 'working' });
    expect(stored?.executor).toBeUndefined();
  });

  it('refuses a continuation by another owner before the task changes', async () => {
    await storeTask(parkedTask('task-of-a'));
    const resume = jest.fn(async () => undefined);

    await expect(continueAs({ sessionId: OTHER_OWNER }, 'task-of-a', resume)).rejects.toBeInstanceOf(TaskNotFoundError);

    expect(await scope.taskStore?.get('task-of-a', OWNER)).toMatchObject({
      status: 'input_required',
      inputResponses: { earlier: { action: 'accept' } },
    });
    expect(resume).not.toHaveBeenCalled();
  });

  it('refuses a continuation whose WAG owner may no longer act before the task changes', async () => {
    const workload = { entry: 'removed-agents', issuer: 'https://wip.example' };
    await storeTask(parkedTask('task-of-agent', { workload }));
    const resume = jest.fn(async () => undefined);
    const agent = { sessionId: OWNER, clientId: 'wag:removed-agents:agent-7' };

    await expect(continueAs(agent, 'task-of-agent', resume)).rejects.toBeInstanceOf(WorkloadEntryDisabledError);

    expect(await scope.taskStore?.get('task-of-agent', OWNER)).toMatchObject({ status: 'input_required' });
    expect(resume).not.toHaveBeenCalled();
  });

  it('refuses a task that is not awaiting input', async () => {
    await storeTask(parkedTask('task-working', { status: 'working', inputRequests: undefined }));

    await expect(continueAs({ sessionId: OWNER }, 'task-working')).rejects.toEqual(
      new TaskUpdateRefusedError('Task task-working is not awaiting input (status: working)'),
    );
  });

  it.each([undefined, null])('refuses inputResponses of %p as required, not as a flow state error', async (answers) => {
    await storeTask(parkedTask('task-no-answers'));
    const resume = jest.fn(async () => undefined);

    await expect(
      runUpdate({ taskId: 'task-no-answers', inputResponses: answers }, { authInfo: { sessionId: OWNER }, resume }),
    ).rejects.toEqual(new TaskUpdateRefusedError('inputResponses is required'));

    expect(await scope.taskStore?.get('task-no-answers', OWNER)).toMatchObject({ status: 'input_required' });
    expect(resume).not.toHaveBeenCalled();
  });

  it('refuses an answer to another question than the task asks before the task changes', async () => {
    await storeTask(parkedTask('task-asks-another', { inputRequests: { next: { method: 'elicitation/create' } } }));
    const resume = jest.fn(async () => undefined);

    await expect(continueAs({ sessionId: OWNER }, 'task-asks-another', resume)).rejects.toBeInstanceOf(
      TaskUpdateRefusedError,
    );

    expect(await scope.taskStore?.get('task-asks-another', OWNER)).toMatchObject({
      status: 'input_required',
      inputResponses: { earlier: { action: 'accept' } },
    });
    expect(resume).not.toHaveBeenCalled();
  });

  it.each([
    ['asks another question', { status: 'input_required' as const }],
    ['is at work', { status: 'working' as const, inputRequests: undefined }],
    ['ended', { status: 'completed' as const, inputRequests: undefined }],
  ])('acknowledges an update sent once more, and changes nothing, while the task %s', async (state, overrides) => {
    const taskId = `task-repeated-${state.replace(/ /g, '-')}`;
    const inputResponses = { approve: { action: 'accept' } };
    await storeTask(
      parkedTask(taskId, { inputRequests: { next: { method: 'elicitation/create' } }, inputResponses, ...overrides }),
    );
    const before = await scope.taskStore?.get(taskId, OWNER);
    const resume = jest.fn(async () => undefined);

    await expect(continueAs({ sessionId: OWNER }, taskId, resume)).resolves.toEqual({});

    expect(await scope.taskStore?.get(taskId, OWNER)).toEqual(before);
    expect(resume).not.toHaveBeenCalled();
  });

  it('acknowledges both of two equal updates sent at once, and resumes the task once', async () => {
    await storeTask(parkedTask('task-sent-twice'));
    const resume = jest.fn(async () => undefined);

    const sent = [1, 2].map(() => continueAs({ sessionId: OWNER }, 'task-sent-twice', resume));

    await expect(Promise.all(sent)).resolves.toEqual([{}, {}]);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('acknowledges an answer to a question the task went on from without it', async () => {
    const asked = { approve: { method: 'elicitation/create' }, name: { method: 'elicitation/create' } };
    await storeTask(parkedTask('task-went-on', { inputRequests: asked }));
    await continueAs({ sessionId: OWNER }, 'task-went-on');
    const resume = jest.fn(async () => undefined);

    const late = { taskId: 'task-went-on', inputResponses: { name: { action: 'accept' } } };
    await expect(runUpdate(late, { authInfo: { sessionId: OWNER }, resume })).resolves.toEqual({});

    expect((await scope.taskStore?.get('task-went-on', OWNER))?.inputResponses).not.toHaveProperty('name');
    expect(resume).not.toHaveBeenCalled();
  });

  it('keeps the answers to the questions the task asks, and ignores the other keys', async () => {
    await storeTask(parkedTask('task-some-asked'));
    const inputResponses = { approve: { action: 'accept' }, later: { action: 'accept' } };

    await runUpdate(
      { taskId: 'task-some-asked', inputResponses },
      { authInfo: { sessionId: OWNER }, resume: jest.fn(async () => undefined) },
    );

    const stored = await scope.taskStore?.get('task-some-asked', OWNER);
    expect(stored?.inputResponses).toEqual({ earlier: { action: 'accept' }, approve: { action: 'accept' } });
  });

  it('refuses a call without a resume callback before the task changes', async () => {
    await storeTask(parkedTask('task-no-resumer'));

    const refusal = runUpdate(
      { taskId: 'task-no-resumer', inputResponses: { approve: { action: 'accept' } } },
      { authInfo: { sessionId: OWNER } },
    );

    await expect(refusal).rejects.toBeInstanceOf(InternalMcpError);
    await expect(refusal).rejects.toMatchObject({ code: 'TASK_RESUME_MISSING' });
    expect(await scope.taskStore?.get('task-no-resumer', OWNER)).toMatchObject({
      status: 'input_required',
      inputResponses: { earlier: { action: 'accept' } },
    });
  });

  it('runs hooks before the owner and liveness checks, also for a refused continuation', async () => {
    await storeTask(parkedTask('task-hooked'));

    await expect(continueAs({ sessionId: OTHER_OWNER }, 'task-hooked')).rejects.toBeInstanceOf(TaskNotFoundError);
    expect(stagesSeenByHooks).toEqual([{ stage: 'findOwnedTask', sessionId: OTHER_OWNER }]);

    stagesSeenByHooks.length = 0;
    await continueAs({ sessionId: OWNER }, 'task-hooked');
    expect(stagesSeenByHooks).toEqual([
      { stage: 'findOwnedTask', sessionId: OWNER },
      { stage: 'checkOwnerLive', sessionId: OWNER },
    ]);
  });
});
