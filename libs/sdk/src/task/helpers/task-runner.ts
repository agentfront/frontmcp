/**
 * Task runner — executes a `tools/call` request in the background and records
 * its terminal outcome.
 *
 * Called synchronously (fire-and-forget) from the task-creation path in the
 * existing `tools:call-tool` flow. The outer HTTP request will already have
 * returned the `CreateTaskResult` by the time this resumes.
 *
 * Runtime approach: we re-dispatch the underlying `tools/call` request through
 * `scope.runFlowForOutput('tools:call-tool', ...)` with the `task` field
 * stripped so the flow executes the tool normally. Any result or thrown error
 * is captured into a TaskOutcome and written to the store as a terminal state.
 *
 * Cross-node cancel: we subscribe to the cancel channel for the duration of
 * execution. If a cancel is signalled, the AbortController fires, which the
 * tool is expected to observe through the standard execution context.
 *
 * @module task/helpers/task-runner
 */

import type { CallToolResult } from '@frontmcp/protocol';
import { runRequestExclusive } from '@frontmcp/utils';

import { LatestValueFlusher } from '../../background-run/latest-value-flusher';
import type { FrontMcpLogger } from '../../common';
import { runningMrtrExchange } from '../../context/frontmcp-context-storage';
import { failureOf, isInputRequired } from '../../errors/mcp-answer';
import { carriedValuesIn } from '../../transport/mcp-20260728/request-state';
import type { TaskStore } from '../store';
import type { TaskRegistry } from '../task.registry';
import { isTerminal, type TaskOutcome, type TaskRecord } from '../task.types';
import { endOfRun, failedRunOutcome, toJsonRpcError } from './run-outcome';
import { keptOnceEnded } from './task-keeping';
import type { TaskNotifier } from './task-notifier';
import { markTaskRunContext } from './task-run-context';

/** How often a task writes the progress of its tool; a Worker may send a store 10,000 queries for one run (D1). */
const PROGRESS_FLUSH_MS = 2_000;

/** Narrow interface over scope to avoid circular type import. */
export interface TaskRunnerScope {
  runFlowForOutput<TInput = unknown, TOutput = unknown>(name: 'tools:call-tool', input: TInput): Promise<TOutput>;
}

export interface RunTaskParams {
  /** Persisted record (already stored in status `working`). */
  record: TaskRecord;
  /** Raw request params AFTER removing the `task` field, to pass to the flow. */
  cleanedRequestParams: Record<string, unknown>;
  /** The original request handler context (carries authInfo etc.). */
  ctx: unknown;
  scope: TaskRunnerScope;
  store: TaskStore;
  registry: TaskRegistry;
  notifier: TaskNotifier;
  logger?: FrontMcpLogger;
}

/**
 * Schedule background execution and return immediately. The returned Promise
 * resolves once the task reaches a terminal state — primarily useful in tests.
 */
export function runTaskInBackground(params: RunTaskParams): Promise<void> {
  // Use microtask dispatch so the outer flow can finish responding with
  // CreateTaskResult before background work kicks off. The task is its own request: in a browser
  // build without AsyncContext it takes its turn after the one that created it (a no-op on Node).
  return Promise.resolve().then(() => runRequestExclusive(() => executeTask(params)));
}

async function executeTask(params: RunTaskParams): Promise<void> {
  const { record, cleanedRequestParams, ctx, scope, store, registry, notifier, logger } = params;
  const { taskId, sessionId } = record;
  const connection = registry.connectionOf(record, (ctx as { authInfo?: object }).authInfo);

  // Bootstrap runs inside the try/finally guard so a failing subscribeCancel()
  // still releases the registry slot and we can record a terminal failure.
  const controller = registry.trackRunning(taskId);
  let unsubscribeCancel: (() => Promise<void>) | undefined;
  let isCancelledElsewhere = false;
  const progressWrites = new LatestValueFlusher<string>(async (statusMessage) => {
    await store.update(taskId, sessionId, { statusMessage }, { ifStatus: ['working'] });
  }, PROGRESS_FLUSH_MS);

  // Preserve the original context INSTANCE (not a plain-object spread) so
  // prototype-backed behavior — e.g. plugins that attach `this.remember` to
  // ExecutionContextBase — remains observable in background runs. We mutate
  // two new fields onto it; they're read-only from the tool's POV.
  const taskCtx = ctx as { signal?: AbortSignal; taskId?: string };
  taskCtx.signal = controller.signal;
  taskCtx.taskId = taskId;
  markTaskRunContext(taskCtx, (progress, total, message) => {
    const count = total === undefined ? `${progress}` : `${progress} of ${total}`;
    progressWrites.push(message ? `${count}: ${message}` : count);
  });

  try {
    unsubscribeCancel = await store.subscribeCancel(taskId, sessionId, () => {
      if (!controller.signal.aborted) {
        isCancelledElsewhere = true;
        controller.abort('tasks/cancel');
      }
    });

    // A cancel before the line above reached nobody here. A record that can't be read yet keeps no task from its run
    const beforeStart = await store.get(taskId, sessionId).catch(() => null);
    if (beforeStart && isTerminal(beforeStart.status)) {
      logger?.debug('[task-runner] task ended before its start', { taskId, status: beforeStart.status });
      registry.forgetConnection(taskId);
      return;
    }

    // Re-dispatch the underlying tools/call through the same flow, minus the
    // `task` param so we execute the tool normally this time.
    const innerRequest = {
      method: 'tools/call' as const,
      params: cleanedRequestParams,
    };

    let outcome: TaskOutcome;
    try {
      const data = await scope.runFlowForOutput<unknown, CallToolResult>('tools:call-tool', {
        request: innerRequest,
        ctx: taskCtx,
      });
      outcome = { kind: 'ok', data };
    } catch (err) {
      // Tasks extension (protocol 2026-07-28): a tool that needs client input
      // parks the task in `input_required` rather than failing. The client
      // reads `inputRequests` from `tasks/get` and answers with `tasks/update`,
      // which resumes execution. This is NOT a terminal state, so return before
      // the terminal write below.
      // A request for input passed to `this.fail()` pauses the task too, as a thrown one does.
      const failure = failureOf(err);
      if (isInputRequired(failure)) {
        await failure.settle?.();
        // Only a running task pauses, checked in the same step as the write: a `tasks/cancel` that lands first
        // keeps the task cancelled, as the spec requires, and it never resumes.
        const paused = await store.update(
          taskId,
          sessionId,
          {
            status: 'input_required',
            statusMessage: 'The task is waiting for additional input.',
            inputRequests: { ...failure.inputRequests },
            carriedValues: carriedValuesIn(failure.requestState),
          },
          { ifStatus: ['working'] },
        );
        if (!paused) {
          logger?.debug('[task-runner] input required but the task is no longer running; leaving it as it is', {
            taskId,
          });
          return;
        }
        logger?.info('[task-runner] task paused awaiting input', {
          taskId,
          keys: Object.keys(failure.inputRequests),
        });
        notifier.sendStatus(paused, connection);
        return;
      }
      outcome = failedRunOutcome(err, cleanedRequestParams, logger);
    }
    await runningMrtrExchange()?.end?.();

    const updated = await store.update(taskId, sessionId, {
      ...endOfRun(outcome),
      ...(controller.signal.aborted && {
        status: 'cancelled',
        statusMessage: 'The task was cancelled before completion.',
      }),
      expiresAt: keptOnceEnded(record),
    });

    // The store never overwrites a terminal state: a `tasks/cancel` (on any node) that settled the task first keeps
    // it cancelled, as spec §Task Cancellation requires, and waiters on tasks/result get that record.
    const settled = updated ?? (await store.get(taskId, sessionId));
    if (!settled || !isTerminal(settled.status)) {
      logger?.debug('[task-runner] record gone before terminal write', { taskId });
      return;
    }
    await store.publishTerminal(settled);
    // A `tasks/cancel` in this process tells the client itself
    const isToldByCancel = !updated && controller.signal.aborted && !isCancelledElsewhere;
    if (!isToldByCancel) notifier.sendStatus(settled, connection);
    registry.forgetConnection(taskId);
  } catch (err) {
    // Any failure below the inner try/catch (store.get/update/publishTerminal,
    // subscribeCancel bootstrap, notifier) lands here. Log, then best-effort
    // mark the task as failed so a client polling tasks/get doesn't spin
    // forever. Uncaught rejections would otherwise escape into the Node event
    // loop since this runs fire-and-forget.
    logger?.error('[task-runner] unhandled error in task lifecycle', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    if (!controller.signal.aborted) controller.abort('task-runner error');
    try {
      const failure = toJsonRpcError(err, logger);
      const failed = await store.update(taskId, sessionId, {
        status: 'failed',
        statusMessage: failure.message,
        outcome: { kind: 'error', error: failure },
        expiresAt: keptOnceEnded(record),
      });
      if (failed) {
        try {
          await store.publishTerminal(failed);
        } catch {
          // best effort — publish failure is already logged by the store
        }
        notifier.sendStatus(failed, connection);
        registry.forgetConnection(taskId);
      }
    } catch {
      // If even the bookkeeping write fails, there's nothing more we can do.
      // The orphan-detection path on the next tasks/get will eventually mark
      // the record failed when the PID probe shows us as gone.
    }
  } finally {
    progressWrites.stop();
    registry.untrack(taskId);
    if (unsubscribeCancel) {
      try {
        await unsubscribeCancel();
      } catch {
        // best effort
      }
    }
  }
}
