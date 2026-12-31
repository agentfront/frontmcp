/**
 * `io.modelcontextprotocol/tasks` extension — protocol 2026-07-28, SEP-2663.
 *
 * Tasks moved out of the core protocol into an official extension and were
 * redesigned:
 *
 * - The blocking `tasks/result` is gone; clients poll `tasks/get`.
 * - `tasks/list` is gone entirely.
 * - `tasks/update` is new — it feeds `inputResponses` to a task that has paused
 *   in `input_required`, which is how a long-running operation does
 *   human-in-the-loop without a second connection.
 * - Servers MAY return a task handle unsolicited; there is no per-request
 *   `params.task` opt-in any more. The gate is the CLIENT declaring the
 *   extension in its per-request capabilities.
 *
 * The wire shape also renames `ttl` → `ttlMs` and `pollInterval` → `pollIntervalMs`,
 * and a task-bearing response is discriminated by `resultType: "task"` rather
 * than by a `task` field on a normal result: the task's fields are the result's own.
 */
import { MCP_20260728_ERROR_CODES } from '@frontmcp/protocol';

import {
  TaskAlreadyTerminalError,
  TaskNotFoundError,
  TaskUpdateRefusedError,
  WorkloadEntryDisabledError,
} from '../../errors';
import { MCP_ERROR_CODES } from '../../errors/mcp.error';
import { type Scope } from '../../scope';
import { principalTaskOwner } from '../../task/task-owner';
import { type TaskRecord } from '../../task/task.types';

/** Extension identifier, as declared in capabilities. */
export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';

/** RPCs this extension defines. */
export const TASKS_EXTENSION_METHODS = ['tasks/get', 'tasks/update', 'tasks/cancel'];

/** Terminal statuses — a task in one of these never changes again. */
export const TERMINAL_TASK_STATUSES = ['completed', 'failed', 'cancelled'];

/** True when the client declared support for the tasks extension on this request. */
export function clientSupportsTasks(clientCapabilities: Record<string, unknown>): boolean {
  const extensions = clientCapabilities['extensions'];
  if (!extensions || typeof extensions !== 'object') return false;
  return TASKS_EXTENSION_ID in (extensions as Record<string, unknown>);
}

/** The spec's answer to a request that needs the extension, from a client that did not declare it. */
export function tasksExtensionRequired(message: string) {
  return {
    code: MCP_20260728_ERROR_CODES.missingRequiredClientCapability,
    message,
    data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
  };
}

/**
 * Project a stored task onto the 2026-07-28 `Task` wire shape.
 *
 * `result` / `error` only appear once the task is terminal, and `inputRequests`
 * only while it is paused waiting for the client — mirroring what the client is
 * actually allowed to act on at each point in the lifecycle.
 * A tool result with `isError: true` is stored as `failed` (2025-11-25) and projected as `completed` here.
 */
export function taskToWire20260728(record: TaskRecord): Record<string, unknown> {
  const status = record.status === 'failed' && record.outcome?.kind === 'ok' ? 'completed' : record.status;
  const wire: Record<string, unknown> = {
    taskId: record.taskId,
    status,
    createdAt: record.createdAt,
    lastUpdatedAt: record.lastUpdatedAt,
    ttlMs: record.ttlMs,
  };

  if (record.pollIntervalMs !== undefined) wire['pollIntervalMs'] = record.pollIntervalMs;
  if (record.statusMessage !== undefined) wire['statusMessage'] = record.statusMessage;

  if (status === 'completed' && record.outcome?.kind === 'ok') {
    wire['result'] = record.outcome.data;
  }
  if (status === 'failed') {
    const { outcome, statusMessage = 'The task failed.' } = record;
    wire['error'] =
      outcome?.kind === 'error' ? outcome.error : { code: MCP_ERROR_CODES.INTERNAL_ERROR, message: statusMessage };
  }
  if (record.status === 'input_required' && record.inputRequests) {
    wire['inputRequests'] = record.inputRequests;
  }

  return wire;
}

/**
 * Build the `CreateTaskResult` (`Result & Task`) a server returns instead of an inline result.
 *
 * Discriminated by `resultType: "task"`, which is why the shared result
 * decorator must not overwrite it.
 */
export function buildCreateTaskResult(record: TaskRecord): Record<string, unknown> {
  return {
    resultType: 'task',
    ...taskToWire20260728(record),
  };
}

/**
 * Derive the owner key a task is stored under.
 *
 * 2026-07-28 has no protocol-level sessions, so a task must be keyed by
 * something that survives across independent requests — the authenticated
 * principal. Anonymous callers have no such identity: two unrelated users would
 * share one key and could read each other's task results, so tasks are refused
 * rather than silently pooled.
 */
export function resolveTaskOwner(
  principal: string,
  serverName: string,
): { ok: true; owner: string } | { ok: false; reason: string } {
  if (!principal || principal === 'anonymous') {
    return {
      ok: false,
      reason:
        'Tasks require an authenticated caller under protocol 2026-07-28: there are no protocol sessions, so an anonymous task could not be scoped to its creator',
    };
  }
  return { ok: true, owner: principalTaskOwner(serverName, principal) };
}

export type TasksDispatchOutcome =
  | { kind: 'result'; result: Record<string, unknown> }
  | { kind: 'error'; status: number; error: { code: number; message: string; data?: unknown } };

export interface TasksDispatchOptions {
  scope: Scope;
  method: string;
  params: Record<string, unknown>;
  /** Owner key the task is stored under (see {@link resolveTaskOwner}). */
  owner: string;
  /** The caller's auth info. */
  authInfo: Record<string, unknown>;
  /** Re-runs a resumed task in the background. */
  resume: (record: TaskRecord) => Promise<void>;
}

const TASK_NOT_FOUND = { code: -32602, message: 'Task not found' };

/**
 * Serve `tasks/get`, `tasks/update` and `tasks/cancel`.
 *
 * These read and mutate the SAME store the 2025-era task methods use, so a
 * task created under either revision is visible to the other — only the wire
 * shape and the method set differ.
 */
export async function dispatchTasksMethod(options: TasksDispatchOptions): Promise<TasksDispatchOutcome> {
  const { scope, method, params, owner, authInfo, resume } = options;

  const store = scope.taskStore;
  if (!store) {
    return { kind: 'error', status: 200, error: { code: -32603, message: 'Task store is not configured' } };
  }

  const taskId = typeof params['taskId'] === 'string' ? (params['taskId'] as string) : undefined;
  if (!taskId) {
    return { kind: 'error', status: 200, error: { code: -32602, message: 'taskId is required' } };
  }

  if (method === 'tasks/update') return updateTask(options, taskId);

  const record = await store.get(taskId, owner);
  // A task belonging to a different principal must be indistinguishable from
  // one that does not exist, or task ids become an existence oracle.
  if (!record) return { kind: 'error', status: 200, error: TASK_NOT_FOUND };

  if (method === 'tasks/get') {
    return { kind: 'result', result: taskToWire20260728(record) };
  }

  // tasks/cancel: a terminal task is already done, and the spec asks servers to acknowledge rather than error.
  if (TERMINAL_TASK_STATUSES.includes(record.status)) return { kind: 'result', result: {} };
  // The hookable flow a 2025-11-25 cancel runs: it signals the runner (SIGTERM for a CLI worker) and every node.
  try {
    await scope.runFlowForOutput('tasks:cancel', {
      request: { method: 'tasks/cancel', params: { taskId } },
      ctx: { authInfo: { ...authInfo, sessionId: owner } },
    });
  } catch (error) {
    if (error instanceof TaskAlreadyTerminalError) return { kind: 'result', result: {} };
    if (error instanceof TaskNotFoundError) return { kind: 'error', status: 200, error: TASK_NOT_FOUND };
    throw error;
  }
  return { kind: 'result', result: {} };
}

/** `tasks/update` through the hookable `tasks:update` flow; its refusals become the same JSON-RPC errors as before. */
async function updateTask(options: TasksDispatchOptions, taskId: string): Promise<TasksDispatchOutcome> {
  const { scope, params, owner, authInfo, resume } = options;
  try {
    await scope.runFlowForOutput('tasks:update', {
      request: { method: 'tasks/update', params: { taskId, inputResponses: params['inputResponses'] } },
      ctx: { authInfo: { ...authInfo, sessionId: owner }, resume },
    });
  } catch (error) {
    if (error instanceof TaskNotFoundError) return { kind: 'error', status: 200, error: TASK_NOT_FOUND };
    if (error instanceof TaskUpdateRefusedError || error instanceof WorkloadEntryDisabledError) {
      return { kind: 'error', status: 200, error: error.toJsonRpcError() };
    }
    throw error;
  }
  return { kind: 'result', result: {} };
}
