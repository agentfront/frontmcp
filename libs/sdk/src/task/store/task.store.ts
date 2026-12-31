/**
 * TaskStore interface — abstraction over persistent state for MCP background tasks.
 *
 * Mirrors the elicitation store design: reads/writes + pub/sub for cross-node
 * result unblocking and cancel signaling.
 *
 * @module task/store/task.store
 */

import type { TaskStatus } from '@frontmcp/protocol';

import type { TaskRecord } from '../task.types';

/** Callback invoked when a task reaches a terminal status. */
export type TaskTerminalCallback = (record: TaskRecord) => void;

/** Callback invoked when a task has been asked to cancel. */
export type TaskCancelCallback = () => void;

/** Unsubscribe handle returned by subscribe* methods. */
export type TaskUnsubscribe = () => Promise<void>;

/** A condition on the stored status that `update()` checks in the same step as its write. */
export interface TaskUpdateCondition {
  /** Write only while the stored status is one of these; any other status leaves the record as it is. */
  ifStatus?: readonly TaskStatus[];
  /** Write only while the task asks at least one of these input requests (keys of its `inputRequests`). */
  ifAsked?: readonly string[];
  /** Write only for the run of this hand-over (see `TaskRecord.handOver`). */
  ifHandOver?: number;
  /** Write only while the run of the last hand-over has started, or has not. */
  ifStarted?: boolean;
  /**
   * Write only while this is still the moment the run says it ends by (`executor.endsBy`), so not once the run said
   * again that it goes on. A store without this condition ends such a run.
   */
  ifEndsBy?: number;
  /** Write only while the task's worker is this process (`executor.pid`), so not once another one runs it. */
  ifPid?: number;
}

/** Result of a paginated list operation. */
export interface TaskListPage {
  tasks: TaskRecord[];
  nextCursor?: string;
}

export interface TaskStore {
  /**
   * Persist a newly-created task record. The store SHOULD honor `expiresAt`
   * as TTL for automatic cleanup. Must fail if a record with the same
   * `taskId` already exists (taskId collisions are a bug upstream).
   */
  create(record: TaskRecord): Promise<void>;

  /** Persist the record unless its owner has `maxActive` unfinished tasks or it expired; `false` writes nothing. */
  createWithinLimit(record: TaskRecord, maxActive: number): Promise<boolean>;

  /**
   * Fetch a task record. Returns `null` if:
   *  - the task does not exist
   *  - the task has expired
   *  - `sessionId` does not match the record's session (hard auth binding)
   */
  get(taskId: string, sessionId: string): Promise<TaskRecord | null>;

  /**
   * Apply a partial patch, atomically with the check of the stored record: a terminal task never changes, and the task
   * changes only while it meets `condition`. Returns the updated record, or `null` when the task no longer exists,
   * belongs to a different session, is terminal or fails `condition`.
   */
  update(
    taskId: string,
    sessionId: string,
    patch: Partial<TaskRecord>,
    condition?: TaskUpdateCondition,
  ): Promise<TaskRecord | null>;

  /**
   * Delete a task record. No-op if not found.
   */
  delete(taskId: string, sessionId: string): Promise<void>;

  /**
   * List tasks owned by `sessionId`, paginated.
   * Cursor format is opaque to callers; implementations define their own.
   */
  list(sessionId: string, opts?: { cursor?: string; pageSize?: number }): Promise<TaskListPage>;

  /**
   * Subscribe for a one-shot terminal notification on the given task.
   * Called once the store observes a terminal status.
   */
  subscribeTerminal(taskId: string, sessionId: string, cb: TaskTerminalCallback): Promise<TaskUnsubscribe>;

  /**
   * Publish a terminal state change. MUST be called after the backing record
   * has been updated to a terminal status.
   */
  publishTerminal(record: TaskRecord): Promise<void>;

  /**
   * Subscribe for cancellation signals. Used by the node running the task to
   * react to a `tasks/cancel` that arrived at a different node.
   */
  subscribeCancel(taskId: string, sessionId: string, cb: TaskCancelCallback): Promise<TaskUnsubscribe>;

  /**
   * Broadcast a cancellation signal. The authoritative state transition to
   * `cancelled` still happens in the flow layer via `update()`.
   */
  publishCancel(taskId: string, sessionId: string): Promise<void>;

  /** Optional teardown hook called during server shutdown. */
  destroy?(): Promise<void>;
}
