import {
  BACKGROUND_RUN_VERSION,
  START_WITHIN_MS,
  type BackgroundRunAddress,
  type BackgroundRunHost,
  type HandedOverRun,
} from '../../background-run/background-run.types';
import { handedOverRun, tokenExpiryOf, type RunCall } from '../../background-run/run-caller';
import { type FrontMcpLogger } from '../../common';
import { callSurfaceOf } from '../../common/availability/availability.utils';
import { type FrontMcpContext } from '../../context';
import { BackgroundRunNotStartedError } from '../../errors/background-run.errors';
import { MrtrExchange } from '../../transport/mcp-20260728/mrtr';
import type { TaskStore } from '../store';
import type { TaskRecord } from '../task.types';
import { failedTask } from './lost-task';
import type { PreparedTaskRun, SpawnContext, TaskRunner } from './task-runner.types';

export interface DurableObjectTaskRunnerDeps {
  host: BackgroundRunHost;
  server: string;
  scopeId: string;
  store: TaskStore;
  /** The context of the request that is served now. */
  currentContext: () => FrontMcpContext | undefined;
  logger?: FrontMcpLogger;
}

/** Hands each task over to a Durable Object of its own, which runs it in an alarm (Cloudflare Workers). */
export class DurableObjectTaskRunner implements TaskRunner {
  readonly kind = 'durable-object' as const;

  constructor(private readonly deps: DurableObjectTaskRunnerDeps) {}

  prepare(record: TaskRecord, { ctx }: SpawnContext): PreparedTaskRun {
    return this.handOver({ ...record, handOver: 1 }, { ...callOf(ctx), isRateLimitTaken: true, inputs: this.inputs() });
  }

  /** Hands a task that waited for its client's input over once more, as the caller that answered. */
  async run(record: TaskRecord, { ctx }: SpawnContext): Promise<void> {
    // The object reads the answers and carried values from the record
    const inputs = this.inputs();
    const asked = inputs && { ...inputs, carriedResponses: undefined, carriedValues: undefined };
    try {
      const { record: next, start } = this.handOver(record, { ...callOf(ctx), inputs: asked });
      if (await this.updateUnstarted(record, { executor: next.executor })) await start();
    } catch (error) {
      await this.failUnstarted(record);
      throw error;
    }
  }

  async cancel(record: TaskRecord): Promise<void> {
    if (record.executor?.host === 'durable-object') await this.deps.host.lookAgain(this.addressOf(record));
  }

  private handOver(record: TaskRecord, call: RunCall): PreparedTaskRun {
    const context = this.deps.currentContext();
    if (!context) throw new BackgroundRunNotStartedError('it was not started in a request');
    const now = Date.now();
    const tokenExpiry = tokenExpiryOf(call.authInfo) ?? Infinity;
    const startBy = Math.min(now + START_WITHIN_MS, tokenExpiry, record.expiresAt);
    const stored: TaskRecord = {
      ...record,
      executor: { host: this.kind, spawnedAt: new Date(now).toISOString(), startBy },
    };
    const run = handedOverRun(this.addressOf(stored), context, call);
    return { record: stored, start: () => this.deliver(stored, run) };
  }

  /** A run whose object took it although its answer was lost goes on; any other one can't start any more. */
  private async deliver(record: TaskRecord, run: HandedOverRun): Promise<void> {
    try {
      await this.deps.host.handOver(run);
    } catch (error) {
      const reason = error instanceof BackgroundRunNotStartedError ? error.getInternalMessage() : String(error);
      this.deps.logger?.error('The hand-over of a task was not confirmed', { taskId: record.taskId, error: reason });
      if (await this.failUnstarted(record)) throw error;
    }
  }

  private async failUnstarted(record: TaskRecord): Promise<boolean> {
    const failed = await this.updateUnstarted(record, failedTask('The task did not start.'));
    if (failed) await this.deps.store.publishTerminal(failed);
    return failed !== null;
  }

  private updateUnstarted(record: TaskRecord, patch: Partial<TaskRecord>): Promise<TaskRecord | null> {
    const { taskId, sessionId, handOver } = record;
    const condition = { ifStatus: ['working'], ifHandOver: handOver, ifStarted: false } as const;
    return this.deps.store.update(taskId, sessionId, patch, condition);
  }

  private addressOf(record: TaskRecord): BackgroundRunAddress {
    return {
      version: BACKGROUND_RUN_VERSION,
      kind: 'task',
      runId: record.taskId,
      owner: record.sessionId,
      server: this.deps.server,
      scopeId: this.deps.scopeId,
      handOver: record.handOver ?? 1,
      startBy: record.executor?.startBy ?? 0,
    };
  }

  private inputs(): RunCall['inputs'] {
    const exchange = this.deps.currentContext()?.getMrtrExchange();
    return exchange instanceof MrtrExchange ? exchange.params : undefined;
  }
}

function callOf(ctx: unknown): RunCall {
  const { authInfo, protocolVersion } = (ctx ?? {}) as { authInfo?: Record<string, unknown>; protocolVersion?: string };
  return { authInfo, protocolVersion, surface: callSurfaceOf(ctx) };
}
