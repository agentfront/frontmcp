/**
 * In-process task runner — dispatches the task via a microtask on the current
 * Node event loop. The default runner for long-lived servers.
 *
 * @module task/helpers/in-process-task-runner
 */

import type { FrontMcpLogger } from '../../common';
import { keepRequestAlive } from '../../context/frontmcp-context-storage';
import type { TaskStore } from '../store';
import type { TaskRegistry } from '../task.registry';
import type { TaskRecord } from '../task.types';
import type { TaskNotifier } from './task-notifier';
import { runTaskInBackground, type TaskRunnerScope } from './task-runner';
import type { SpawnContext, TaskRunner } from './task-runner.types';

/** How often a running task says that its process lives, and for how long that holds. */
const HEARTBEAT_MS = 10_000;
const HEARTBEAT_HOLDS_MS = 30_000;

export interface InProcessTaskRunnerDeps {
  scope: TaskRunnerScope;
  store: TaskStore;
  registry: TaskRegistry;
  notifier: TaskNotifier;
  logger?: FrontMcpLogger;
}

export class InProcessTaskRunner implements TaskRunner {
  readonly kind = 'in-process' as const;

  constructor(private readonly deps: InProcessTaskRunnerDeps) {}

  async run(record: TaskRecord, context: SpawnContext): Promise<void> {
    const { store, logger } = this.deps;
    const { taskId, sessionId } = record;
    const executor = { host: this.kind, spawnedAt: new Date().toISOString() };
    const sayAlive = () =>
      store.update(
        taskId,
        sessionId,
        { executor: { ...executor, endsBy: Date.now() + HEARTBEAT_HOLDS_MS } },
        { ifStatus: ['working'] },
      );
    await sayAlive();
    const heartbeat = setInterval(() => {
      sayAlive().catch((error: unknown) =>
        logger?.warn('[InProcessTaskRunner] could not renew the heartbeat of a task', { taskId, error: String(error) }),
      );
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    const running = runTaskInBackground({
      record,
      cleanedRequestParams: context.cleanedRequestParams,
      ctx: context.ctx,
      scope: this.deps.scope,
      store: this.deps.store,
      registry: this.deps.registry,
      notifier: this.deps.notifier,
      logger: this.deps.logger,
    }).finally(() => clearInterval(heartbeat));
    keepRequestAlive(running);
  }

  async cancel(record: TaskRecord): Promise<void> {
    // Fire the AbortController for a task running on this node, best-effort.
    this.deps.registry.abort(record.taskId, 'tasks/cancel');
  }
}
