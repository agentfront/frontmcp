import {
  RUN_ENDS_WITHIN_MS,
  RUN_LIMIT_MS,
  type BackgroundRunAddress,
  type HandedOverRun,
} from '../../background-run/background-run.types';
import { type HandedOverWork } from '../../background-run/handed-over-run';
import { startableCaller, type RunCaller } from '../../background-run/run-caller';
import { callAuthInfoOf, contextOfRun, holdToActiveSkills } from '../../background-run/run-context';
import { settledWithinRunLimit } from '../../background-run/run-time-limit';
import { FrontMcpContextStorage, type FrontMcpContext } from '../../context';
import { TaskResultNotKeptError, TaskStoreNotInitializedError } from '../../errors';
import { type Scope } from '../../scope';
import { MrtrExchange } from '../../transport/mcp-20260728/mrtr';
import { endOfLostTask, failedTask } from '../helpers/lost-task';
import { keptWhileRunning } from '../helpers/task-keeping';
import { TaskNotifier } from '../helpers/task-notifier';
import { markCountedTaskRun } from '../helpers/task-run-context';
import { runTaskInBackground } from '../helpers/task-runner';
import type { TaskStore } from '../store';
import { sessionOfTaskOwner } from '../task-owner';
import type { TaskRegistry } from '../task.registry';
import { isTerminal, type TaskRecord } from '../task.types';

/** A task in the Durable Object it was handed over to. */
export class HandedOverTask implements HandedOverWork {
  private readonly logger: Scope['logger'];
  private readonly store: TaskStore;
  private readonly registry: TaskRegistry;
  private readonly notifier: TaskNotifier;

  constructor(
    private readonly scope: Scope,
    private readonly address: BackgroundRunAddress,
    private readonly platformEnv: unknown,
  ) {
    const { logger, taskStore, tasks } = scope;
    if (!taskStore || !tasks) throw new TaskStoreNotInitializedError();
    this.logger = logger.child('HandedOverTask');
    this.notifier = new TaskNotifier(scope.notifications, this.logger);
    this.store = taskStore;
    this.registry = tasks;
  }

  async run(run: HandedOverRun, startedAt: number): Promise<void> {
    await this.tellingItsSession(() => this.runOnce(run, startedAt));
  }

  private async runOnce(run: HandedOverRun, startedAt: number): Promise<void> {
    const { runId, owner, handOver } = this.address;
    const caller = startableCaller(run, this.logger);
    if (!caller) {
      await this.end(failedTask('The task did not start.'), { ifStarted: false });
      return;
    }
    const stored = await this.store.get(runId, owner);
    if (!stored?.executor) return;
    const context = await contextOfRun(this.scope, caller, this.platformEnv);
    if (!(await holdToActiveSkills(this.scope, context, stored.skillSession))) {
      await this.end(failedTask('The server cannot tell which skills were active when this task was created.'));
      return;
    }
    const endsBy = startedAt + RUN_ENDS_WITHIN_MS;
    // A cancel, an end or another hand-over that landed first wins: this run then never starts
    const record = await this.store.update(
      runId,
      owner,
      { executor: { ...stored.executor, endsBy }, expiresAt: keptWhileRunning(stored, endsBy) },
      { ifStatus: ['working'], ifHandOver: handOver, ifStarted: false },
    );
    if (!record) return;
    const running = this.scope.providers
      .get(FrontMcpContextStorage)
      .runWithContext(context, () => this.runTool(record, caller, context));
    await settledWithinRunLimit(Promise.resolve(running), startedAt, () => this.stopAtLimit());
  }

  async lookAgain(): Promise<void> {
    const { runId, owner, handOver } = this.address;
    const record = await this.store.get(runId, owner);
    if (record && !isTerminal(record.status) && record.handOver === handOver) return;
    this.scope.notifications.endTellingElsewhere();
    this.registry.abort(runId, 'tasks/cancel');
  }

  async endUnfinished(): Promise<void> {
    const { runId, owner } = this.address;
    const record = await this.store.get(runId, owner);
    if (record) await this.tellingItsSession(() => this.end(endOfLostTask(record)));
  }

  /** Its session is the one that owns the task, whatever session id the call named. */
  private tellingItsSession(work: () => Promise<void>): Promise<void> {
    return this.scope.notifications.tellingElsewhere(sessionOfTaskOwner(this.address.owner), work);
  }

  private async runTool(record: TaskRecord, caller: RunCaller, context: FrontMcpContext): Promise<void> {
    const { scope, registry, logger } = this;
    const { surface, protocolVersion, inputs, isRateLimitTaken } = caller.call;
    const mrtrExchange =
      inputs &&
      new MrtrExchange({
        ...inputs,
        carriedResponses: { ...inputs.carriedResponses, ...record.inputResponses },
        carriedValues: record.carriedValues ?? inputs.carriedValues,
      });
    if (mrtrExchange) context.setMrtrExchange(mrtrExchange);
    const ctx = { authInfo: callAuthInfoOf(caller), surface, protocolVersion, mrtrExchange };
    if (isRateLimitTaken) markCountedTaskRun(ctx);
    await runTaskInBackground({
      record,
      cleanedRequestParams: record.request.params,
      ctx,
      scope: scope as unknown as Parameters<typeof runTaskInBackground>[0]['scope'],
      store: this.storeOfThisRun(),
      registry,
      notifier: this.notifier,
      logger,
    });
  }

  /** The store as this run writes to it: only while the task is its own, and an end the store fails to write twice. */
  private storeOfThisRun(): TaskStore {
    const { store, logger } = this;
    const { handOver } = this.address;
    const update: TaskStore['update'] = async (taskId, owner, patch, condition) => {
      const write = () => store.update(taskId, owner, patch, { ...condition, ifHandOver: handOver });
      if (!patch.status || !isTerminal(patch.status)) return write();
      try {
        return await write();
      } catch (error) {
        logger.warn('The end of a task could not be written, writing it once more', { taskId, error: String(error) });
      }
      try {
        return await write();
      } catch (error) {
        logger.error('The result of a task could not be kept', { taskId, error: String(error) });
        throw patch.outcome?.kind === 'ok' ? new TaskResultNotKeptError() : error;
      }
    };
    return Object.create(store, { update: { value: update } }) as TaskStore;
  }

  /** The store first, as for a cancel: whoever ended the task meanwhile wins, and the tool is stopped in any case. */
  private async stopAtLimit(): Promise<void> {
    const minutes = RUN_LIMIT_MS / 60_000;
    try {
      await this.end(failedTask(`The task was stopped after ${minutes} minutes, the longest it may run here.`));
    } finally {
      this.registry.abort(this.address.runId, 'time limit');
    }
  }

  private async end(end: Partial<TaskRecord>, condition: { ifStarted?: boolean } = {}): Promise<void> {
    const { runId, owner, handOver } = this.address;
    const ended = await this.store.update(runId, owner, end, {
      ifStatus: ['working'],
      ifHandOver: handOver,
      ...condition,
    });
    if (!ended) return;
    await this.store.publishTerminal(ended);
    this.notifier.sendStatus(ended);
  }
}
