/** tasks/update (2026-07-28 tasks extension): every check runs in a stage before `mergeAndResume` changes the task. */

import { internalZ as z } from '@frontmcp/lazy-zod';
import { type AuthInfo } from '@frontmcp/protocol';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions } from '../../common';
import { isWorkloadOwnerLive, workloadOwnerOf } from '../../common/utils/workload-owner.utils';
import {
  InternalMcpError,
  InvalidInputError,
  InvalidMethodError,
  TaskNotFoundError,
  TaskStoreNotInitializedError,
  TaskUpdateRefusedError,
  WorkloadEntryDisabledError,
} from '../../errors';
import { askedBefore, asksFor } from '../helpers/asked-inputs';
import type { TaskRecord } from '../task.types';

/** Re-runs a resumed task in the background; the transport that received the update supplies it. */
export type ResumeTask = (record: TaskRecord) => Promise<void>;

const inputSchema = z.object({
  request: z.object({
    method: z.string(),
    params: z.object({ taskId: z.string(), inputResponses: z.unknown() }),
  }),
  ctx: z.any(),
});

const outputSchema = z.object({});

const stateSchema = z.object({
  taskId: z.string(),
  owner: z.string(),
  authInfo: z.any() as z.ZodType<AuthInfo>,
  inputResponses: z.unknown(),
  resume: z.any() as z.ZodType<ResumeTask>,
  record: z.any() as z.ZodType<TaskRecord>,
});

const plan = {
  pre: ['parseInput', 'findOwnedTask', 'checkAwaitingInput', 'checkOwnerLive'],
  execute: ['mergeAndResume'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'tasks:update': FlowRunOptions<
      TasksUpdateFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'tasks:update' as const;
const { Stage } = FlowHooksOf<'tasks:update'>(name);

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class TasksUpdateFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('TasksUpdateFlow');

  @Stage('parseInput')
  async parseInput() {
    let method!: string;
    let params: { taskId: string; inputResponses?: unknown };
    let ctx: { authInfo?: AuthInfo; resume?: ResumeTask } | undefined;
    try {
      const parsed = inputSchema.parse(this.rawInput);
      method = parsed.request.method;
      params = parsed.request.params;
      ctx = parsed.ctx as { authInfo?: AuthInfo; resume?: ResumeTask } | undefined;
    } catch (e) {
      throw new InvalidInputError('Invalid tasks/update request', e instanceof z.ZodError ? e.issues : undefined);
    }
    if (method !== 'tasks/update') {
      throw new InvalidMethodError(method, 'tasks/update');
    }
    const authInfo = ctx?.authInfo;
    if (!authInfo?.sessionId) {
      throw new InternalMcpError('Session ID missing in authorized flow', 'AUTH_INFO_MISSING');
    }
    // Without a resumer the task would move to working and never run.
    if (typeof ctx?.resume !== 'function') {
      throw new InternalMcpError('tasks/update needs a resume callback', 'TASK_RESUME_MISSING');
    }
    this.state.set({
      taskId: params.taskId,
      owner: authInfo.sessionId,
      authInfo,
      inputResponses: params.inputResponses,
      resume: ctx.resume,
    });
  }

  @Stage('findOwnedTask')
  async findOwnedTask() {
    const store = this.scope.taskStore;
    if (!store) throw new TaskStoreNotInitializedError();
    const { taskId, owner } = this.state.required;

    // A task of another owner is not found, so task ids are no existence oracle.
    const record = await store.get(taskId, owner);
    if (!record) throw new TaskNotFoundError(taskId);
    this.state.set({ record });
  }

  @Stage('checkAwaitingInput')
  async checkAwaitingInput() {
    const { taskId, record } = this.state.required;
    const inputResponses = this.state.get('inputResponses');
    if (!inputResponses || typeof inputResponses !== 'object') {
      throw new TaskUpdateRefusedError('inputResponses is required');
    }
    // An answer counts for a question the task asks now: any other key is ignored
    const asksNow = (key: string) => record.status === 'input_required' && asksFor(record, key);
    const answers = Object.entries(inputResponses).filter(([key]) => asksNow(key));
    if (answers.length === 0) this.acknowledgeRepeated(record, inputResponses);
    if (record.status !== 'input_required') {
      throw new TaskUpdateRefusedError(`Task ${taskId} is not awaiting input (status: ${record.status})`);
    }
    if (answers.length === 0) throw new TaskUpdateRefusedError(`Task ${taskId} is not awaiting this input`);
    this.state.set({ inputResponses: Object.fromEntries(answers) });
  }

  @Stage('checkOwnerLive')
  async checkOwnerLive() {
    const { authInfo, record } = this.state.required;
    // A WAG principal's task continues only while its entry is live; the caller is the owner, the record names the entry
    const taskOwner = {
      sub: workloadOwnerOf({ ...authInfo }).sub,
      workload: record.workload,
    };
    if (!(await isWorkloadOwnerLive(this.scope.auth, taskOwner))) {
      throw new WorkloadEntryDisabledError();
    }
  }

  @Stage('mergeAndResume')
  async mergeAndResume() {
    const store = this.scope.taskStore;
    if (!store) throw new TaskStoreNotInitializedError();
    const { taskId, owner, inputResponses, record, resume } = this.state.required;

    // Merge rather than replace: a multi-step task gathers answers over several updates.
    const merged = { ...(record.inputResponses ?? {}), ...(inputResponses as Record<string, Record<string, unknown>>) };
    const nextRun =
      record.executor?.host === 'durable-object' && (await import('../helpers/lost-task.js')).nextHandOver(record);
    // Only a task that still asks what is answered resumes: a cancel or another tasks/update that landed first wins
    const resumed = await store.update(
      taskId,
      owner,
      {
        status: 'working',
        statusMessage: 'The operation is now in progress.',
        inputResponses: merged,
        inputRequests: undefined,
        askedInputs: [...new Set([...(record.askedInputs ?? []), ...Object.keys(record.inputRequests ?? {})])],
        // The worker that paused the task ended: the run that goes on has another one
        executor: undefined,
        ...nextRun,
      },
      { ifStatus: ['input_required'], ifAsked: Object.keys(inputResponses as object) },
    );
    if (!resumed) {
      const changed = await store.get(taskId, owner);
      if (changed) this.acknowledgeRepeated(changed, inputResponses);
      throw new TaskUpdateRefusedError(`Task ${taskId} is not awaiting input`);
    }

    const resuming = resume(resumed).catch((error: unknown) => {
      this.scope.logger.error('mcp-20260728: resumed task failed', {
        taskId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // Only a hand-over is awaited, as nothing goes on here after the answer: else tasks/update acknowledges at once
    if (this.scope.tasks?.runner?.kind === 'durable-object') await resuming;

    this.respond({});
  }

  /**
   * Acknowledges an update that answers a question the task asked before and went on from, and changes nothing: a client
   * sends its request again when the answer to it was lost.
   */
  private acknowledgeRepeated(record: TaskRecord, inputResponses: unknown): void {
    if (Object.keys(inputResponses as object).some((key) => askedBefore(record, key))) this.respond({});
  }
}
