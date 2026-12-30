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
import { ErrorHandler, InputRequiredSignal } from '../../errors';
import { toolCallErrorResult } from '../../transport/mcp-handlers/call-tool-error.utils';
import { toSdkMcpError } from '../../transport/mcp-handlers/mcp-error.utils';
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
  const connection = registry.connectionOf(record, (ctx as { authInfo?: object }).authInfo);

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
      if (err instanceof InputRequiredSignal) {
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

        const paused = await store.update(
          taskId,
          sessionId,
          {
            status: 'input_required',
            statusMessage: 'The task is waiting for additional input.',
            inputRequests: err.inputRequests,
          },
          { ifStatus: ['working'] },
        );
        logger?.info('[task-runner] task paused awaiting input', {
          taskId,
          keys: Object.keys(err.inputRequests),
        });
        if (paused) notifier.sendStatus(paused, connection);
        return;
      }
      // The same outcome an inline call gets: an `isError` result, or a JSON-RPC error for a protocol-level one.
      try {
        outcomeOk = toolCallErrorResult(err, {
          errorHandler: new ErrorHandler({ logger }),
          toolName: String(cleanedRequestParams['name'] ?? 'unknown'),
          logger,
        });
      } catch (protocolError) {
        outcomeErr = toJsonRpcError(protocolError);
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
      notifier.sendStatus(current, connection);
      registry.forgetConnection(taskId);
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

    // A cancel that landed since the read above stays: the store wrote nothing
    const settled = updated ?? (await store.get(taskId, sessionId));
    if (settled && isTerminal(settled.status)) {
      await store.publishTerminal(settled);
      notifier.sendStatus(settled, connection);
      registry.forgetConnection(taskId);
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
      const failure = toJsonRpcError(err);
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
        notifier.sendStatus(failed, connection);
        registry.forgetConnection(taskId);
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

/** The JSON-RPC error a protocol-level failure answers with; an internal error is masked in production. */
function toJsonRpcError(err: unknown): TaskJsonRpcError {
  const sdkError = toSdkMcpError(err);
  // McpError prefixes its message with "MCP error <code>: "; the code is already in the payload.
  const message = sdkError.message.replace(/^MCP error -?\d+: /, '');
  return sdkError.data === undefined
    ? { code: sdkError.code, message }
    : { code: sdkError.code, message, data: sdkError.data };
}
