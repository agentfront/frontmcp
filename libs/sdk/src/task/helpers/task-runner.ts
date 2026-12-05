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

import type { FrontMcpLogger } from '../../common';
import { toMcpAnswer } from '../../errors';
import { failureOf, isInputRequired, resultTextOf } from '../../errors/mcp-answer';
import { respondedResultOf, toolCallAnswer } from '../../transport/mcp-handlers/call-tool-error.utils';
import type { TaskStore } from '../store';
import type { TaskRegistry } from '../task.registry';
import { isTerminal, type TaskJsonRpcError, type TaskRecord } from '../task.types';
import type { TaskNotifier } from './task-notifier';
import { markTaskRunContext } from './task-run-context';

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

  // Bootstrap runs inside the try/finally guard so a failing subscribeCancel()
  // still releases the registry slot and we can record a terminal failure.
  const controller = registry.trackRunning(taskId);
  let unsubscribeCancel: (() => Promise<void>) | undefined;

  // Preserve the original context INSTANCE (not a plain-object spread) so
  // prototype-backed behavior — e.g. plugins that attach `this.remember` to
  // ExecutionContextBase — remains observable in background runs. We mutate
  // two new fields onto it; they're read-only from the tool's POV.
  const taskCtx = ctx as { signal?: AbortSignal; taskId?: string };
  taskCtx.signal = controller.signal;
  taskCtx.taskId = taskId;
  markTaskRunContext(taskCtx);

  try {
    unsubscribeCancel = await store.subscribeCancel(taskId, sessionId, () => {
      if (!controller.signal.aborted) {
        controller.abort('tasks/cancel');
      }
    });

    // Re-dispatch the underlying tools/call through the same flow, minus the
    // `task` param so we execute the tool normally this time.
    const innerRequest = {
      method: 'tools/call' as const,
      params: cleanedRequestParams,
    };

    let outcomeOk: CallToolResult | undefined;
    let outcomeErr: TaskJsonRpcError | undefined;
    try {
      outcomeOk = await scope.runFlowForOutput<unknown, CallToolResult>('tools:call-tool', {
        request: innerRequest,
        ctx: taskCtx,
      });
    } catch (err) {
      // Tasks extension (protocol 2026-07-28): a tool that needs client input
      // parks the task in `input_required` rather than failing. The client
      // reads `inputRequests` from `tasks/get` and answers with `tasks/update`,
      // which resumes execution. This is NOT a terminal state, so return before
      // the terminal write below.
      // A request for input passed to `this.fail()` pauses the task too, as a thrown one does.
      const failure = failureOf(err);
      if (isInputRequired(failure)) {
        // Never overwrite a terminal state. A concurrent `tasks/cancel` may have
        // already settled this record, and the spec requires a cancelled task to
        // STAY cancelled even if execution continued past the signal.
        const beforePause = await store.get(taskId, sessionId);
        if (!beforePause || isTerminal(beforePause.status)) {
          logger?.debug('[task-runner] input required but task already terminal; leaving as-is', {
            taskId,
            status: beforePause?.status,
          });
          return;
        }

        const paused = await store.update(taskId, sessionId, {
          status: 'input_required',
          statusMessage: 'The task is waiting for additional input.',
          inputRequests: failure.inputRequests,
        });
        logger?.info('[task-runner] task paused awaiting input', {
          taskId,
          keys: Object.keys(failure.inputRequests),
        });
        if (paused) notifier.sendStatus(paused);
        return;
      }
      // The same answer an inline call gets (toMcpAnswer), stored as it is: an `isError` result, or the JSON-RPC
      // error of a protocol-level one (a missing client capability is -32021 here too).
      const toolName = String(cleanedRequestParams['name'] ?? 'unknown');
      outcomeOk = respondedResultOf(err, { toolName, logger });
      if (!outcomeOk) {
        const answer = toolCallAnswer(err, { toolName, logger });
        if (answer.outcome === 'result') outcomeOk = answer.result;
        else if (answer.outcome === 'protocol') outcomeErr = answer.jsonRpc as TaskJsonRpcError;
        else outcomeErr = toJsonRpcError(new Error('A task cannot ask for input outside protocol 2026-07-28'));
      }
    }

    // Check the currently-stored status first: if something else (e.g. a
    // `tasks/cancel` on another node) already wrote a terminal state, leave it
    // alone. This matches spec §Task Cancellation: "Once a task is cancelled,
    // it MUST remain in cancelled status even if execution continues."
    const current = await store.get(taskId, sessionId);
    if (!current) {
      logger?.debug('[task-runner] record gone before terminal write', { taskId });
      return;
    }
    if (isTerminal(current.status)) {
      // Publish anyway so any waiter on tasks/result gets unblocked by the
      // already-terminal record.
      await store.publishTerminal(current);
      notifier.sendStatus(current);
      return;
    }

    const isErrorResult = outcomeErr !== undefined || outcomeOk?.isError === true;
    const finalStatus = controller.signal.aborted ? 'cancelled' : isErrorResult ? 'failed' : 'completed';
    const statusMessage = controller.signal.aborted
      ? 'The task was cancelled before completion.'
      : (outcomeErr?.message ?? (outcomeOk?.isError === true ? 'Tool execution returned isError: true' : undefined));

    const updated = await store.update(taskId, sessionId, {
      status: finalStatus,
      statusMessage,
      outcome: outcomeErr
        ? { kind: 'error', error: outcomeErr }
        : outcomeOk
          ? { kind: 'ok', data: outcomeOk }
          : undefined,
    });

    if (updated) {
      await store.publishTerminal(updated);
      notifier.sendStatus(updated);
    }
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
      });
      if (failed) {
        try {
          await store.publishTerminal(failed);
        } catch {
          // best effort — publish failure is already logged by the store
        }
        notifier.sendStatus(failed);
      }
    } catch {
      // If even the bookkeeping write fails, there's nothing more we can do.
      // The orphan-detection path on the next tasks/get will eventually mark
      // the record failed when the PID probe shows us as gone.
    }
  } finally {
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

/** The JSON-RPC error a failure of the task's own bookkeeping answers with: masked in production, as on every path. */
function toJsonRpcError(err: unknown, logger?: FrontMcpLogger): TaskJsonRpcError {
  const answer = toMcpAnswer(err, { method: 'tools/call', ...(logger ? { logger } : {}) });
  if (answer.outcome === 'protocol') return answer.jsonRpc as TaskJsonRpcError;
  if (answer.outcome === 'result') {
    return { code: -32603, message: resultTextOf(answer.result), data: answer.result._meta };
  }
  return { code: -32603, message: answer.signal.message };
}
