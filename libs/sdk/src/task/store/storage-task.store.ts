/**
 * Storage-backed TaskStore implementation.
 *
 * Uses `@frontmcp/utils` storage abstractions (memory / Redis / Upstash) with
 * automatic TTL, key namespacing, and pub/sub for cross-node signalling.
 *
 * Key layout (under the store's NamespacedStorage):
 *  - `records:{sessionId}:{taskId}` — the TaskRecord JSON
 *  - `slots:{sessionId}:{n}` — the taskId holding the owner's concurrency slot `n`; expires with its record
 *  - `index:{sessionId}:{n}` — the taskId a session created `n`th, which `tasks/list` pages through; expires with it
 *  - `index-count:{sessionId}` — how many index positions the session used; kept as long as its longest-lived task
 *  - `index-of:`, `index-start:`, `index-ready:{sessionId}` — the rest of the index: see `task-session-index.ts`
 *  - Pub/sub channels:
 *      - `terminal:{taskId}` — fires when a task reaches terminal status
 *      - `cancel:{taskId}`   — fires when a task is asked to cancel
 *
 * @module task/store/storage-task.store
 */

import {
  base64urlDecode,
  base64urlEncode,
  expiresAtToTTL,
  StorageNotSupportedError,
  TypedStorage,
  type NamespacedStorage,
  type Unsubscribe,
} from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common';
import { asksFor } from '../helpers/asked-inputs';
import { isAlive, isLocalWorker } from '../helpers/process-liveness';
import { isTerminal, TASK_DEFAULTS, type TaskListSource, type TaskRecord } from '../task.types';
import type { TaskSessionIndex } from './task-session-index';
import type { TaskStoreOptions } from './task-store.factory';
import type {
  TaskCancelCallback,
  TaskListPage,
  TaskStore,
  TaskTerminalCallback,
  TaskUnsubscribe,
  TaskUpdateCondition,
} from './task.store';

const TERMINAL_CHANNEL_PREFIX = 'terminal:';
const CANCEL_CHANNEL_PREFIX = 'cancel:';
const RECORDS_NAMESPACE = 'records';
const SLOTS_NAMESPACE = 'slots';

const DEFAULT_PAGE_SIZE = 50;
/** How often a running task reads its record for a cancel on a shared store without pub/sub (D1, Durable Objects). */
export const CANCEL_POLL_INTERVAL_MS = 1000;
const MAX_UPDATE_ATTEMPTS = 8;

function recordKey(sessionId: string, taskId: string): string {
  return `${sessionId}:${taskId}`;
}

function slotKey(sessionId: string, slot: number): string {
  return `${sessionId}:${slot}`;
}

/**
 * Whether a record may change: a terminal task never does, `ifStatus` names the statuses it may change from,
 * `ifAsked` the input requests of which it must ask one, `ifHandOver` its hand-over, `ifStarted` whether that run has
 * started, `ifEndsBy` until when it said it runs and `ifPid` its worker.
 */
function isUpdatable(record: TaskRecord, condition: TaskUpdateCondition): boolean {
  if (isTerminal(record.status)) return false;
  if (condition.ifAsked && !condition.ifAsked.some((key) => asksFor(record, key))) return false;
  if (condition.ifHandOver !== undefined && record.handOver !== condition.ifHandOver) return false;
  const hasStarted = record.executor?.endsBy !== undefined;
  if (condition.ifStarted !== undefined && condition.ifStarted !== hasStarted) return false;
  if (condition.ifEndsBy !== undefined && record.executor?.endsBy !== condition.ifEndsBy) return false;
  if (condition.ifPid !== undefined && record.executor?.pid !== condition.ifPid) return false;
  return condition.ifStatus === undefined || condition.ifStatus.includes(record.status);
}

export class StorageTaskStore implements TaskStore {
  private readonly storage: NamespacedStorage;
  private readonly records: TypedStorage<TaskRecord>;
  /** The records as the strings stored, which a compare-and-set compares. */
  private readonly rawRecords: NamespacedStorage;
  private readonly slots: NamespacedStorage;
  /** Loaded with the first task write or index list, so a server that never runs a task does not carry it. */
  private sessionIndex?: Promise<TaskSessionIndex>;
  private readonly logger?: FrontMcpLogger;
  private readonly listFrom: TaskListSource;
  private readonly maxTtlMs: number;
  private readonly cancelPollIntervalMs?: number;

  private readonly terminalCallbacks = new Map<string, Set<TaskTerminalCallback>>();
  private readonly terminalSubs = new Map<string, Unsubscribe>();
  private readonly cancelCallbacks = new Map<string, Set<TaskCancelCallback>>();
  private readonly cancelSubs = new Map<string, Unsubscribe>();

  constructor(
    storage: NamespacedStorage,
    logger?: FrontMcpLogger,
    options: Pick<TaskStoreOptions, 'listFrom' | 'maxTtlMs'> & { cancelPollIntervalMs?: number } = {},
  ) {
    this.storage = storage;
    this.logger = logger;
    this.listFrom = options.listFrom ?? 'index';
    this.maxTtlMs = options.maxTtlMs ?? TASK_DEFAULTS.maxTtlMs;
    this.cancelPollIntervalMs = options.cancelPollIntervalMs;
    this.rawRecords = storage.namespace(RECORDS_NAMESPACE);
    this.records = new TypedStorage(this.rawRecords);
    this.slots = storage.namespace(SLOTS_NAMESPACE);
  }

  async create(record: TaskRecord): Promise<void> {
    const ttlSeconds = expiresAtToTTL(record.expiresAt);
    if (ttlSeconds <= 0) {
      this.logger?.warn('[StorageTaskStore] create: record already expired, skipping', {
        taskId: record.taskId,
      });
      return;
    }
    const key = recordKey(record.sessionId, record.taskId);
    // Indexed first: a session without an index yet scans for its earlier tasks, which must not find this one
    await (await this.loadSessionIndex()).add(record, ttlSeconds);
    await this.records.set(key, record, { ttlSeconds });
    this.logger?.debug('[StorageTaskStore] created', { taskId: record.taskId, ttlSeconds });
  }

  /** A task holds one of its owner's `maxActive` slot keys, claimed by a write-if-absent, until it finishes. */
  async createWithinLimit(record: TaskRecord, maxActive: number): Promise<boolean> {
    const ttlSeconds = expiresAtToTTL(record.expiresAt);
    if (ttlSeconds <= 0) return false;
    const slot = await this.acquireSlot(record, maxActive, ttlSeconds);
    if (slot === undefined) return false;
    const slotted: TaskRecord = { ...record, concurrencySlot: slot };
    try {
      await this.create(slotted);
    } catch (err) {
      await this.releaseSlot(slotted);
      throw err;
    }
    return true;
  }

  async get(taskId: string, sessionId: string): Promise<TaskRecord | null> {
    const record = await this.records.get(recordKey(sessionId, taskId));
    if (!record) return null;
    // Hard session binding: even if key lookup succeeded (shouldn't, since we
    // scope by sessionId), verify the record's own sessionId.
    if (record.sessionId !== sessionId) return null;
    if (record.expiresAt && Date.now() > record.expiresAt) {
      // Best effort: the expired task is answered as gone even when its index entry cannot be removed
      await this.deleteUnchanged(record, JSON.stringify(record)).catch((error: unknown) =>
        this.logger?.warn('[StorageTaskStore] failed to clean up an expired task', {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return null;
    }
    return (await this.isLost(record)) ? this.records.get(recordKey(sessionId, taskId)) : record;
  }

  /** Whether the task's run can't end itself any more: it has ended then. A run of this process is subscribed to its cancel. */
  private async isLost(record: TaskRecord): Promise<boolean> {
    const host = record.executor?.host;
    const isRunElsewhere = host === 'in-process' && !this.cancelCallbacks.has(record.taskId);
    if (host !== 'durable-object' && !isRunElsewhere) return false;
    const { endIfLost } = await import('../helpers/lost-task.js');
    return endIfLost(this, record);
  }

  /**
   * Writes the patch only over the record it read (compare-and-set), so a concurrent change, such as a `tasks/cancel`,
   * is never overwritten: the patch is checked again against what that change stored. A store without compare-and-set
   * (Cloudflare KV) writes after the check.
   */
  async update(
    taskId: string,
    sessionId: string,
    patch: Partial<TaskRecord>,
    condition: TaskUpdateCondition = {},
  ): Promise<TaskRecord | null> {
    const key = recordKey(sessionId, taskId);
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const stored = await this.rawRecords.get(key);
      if (stored === null) return null;
      const existing = JSON.parse(stored) as TaskRecord;
      if (existing.sessionId !== sessionId) return null;
      if (existing.expiresAt && Date.now() > existing.expiresAt) {
        if (await this.deleteUnchanged(existing, stored)) return null;
        continue;
      }
      if (!isUpdatable(existing, condition)) return null;
      const merged: TaskRecord = {
        ...existing,
        ...patch,
        // Identity fields are never overwritten via patch.
        taskId: existing.taskId,
        sessionId: existing.sessionId,
        createdAt: existing.createdAt,
        lastUpdatedAt: new Date().toISOString(),
      };
      const ttlSeconds = expiresAtToTTL(merged.expiresAt);
      if (ttlSeconds <= 0) {
        if (await this.deleteUnchanged(existing, stored)) return null;
        continue;
      }
      if (!(await this.writeOver(key, stored, merged, ttlSeconds))) continue;
      // Asked for an expiry: the index takes it, never shortening, also when a retry finds the record already saved
      if (patch.expiresAt !== undefined) await (await this.loadSessionIndex()).extend(merged, ttlSeconds);
      if (isTerminal(merged.status)) await this.releaseSlot(merged);
      else if (patch.expiresAt !== undefined) await this.keepSlot(merged, ttlSeconds);
      return merged;
    }
    throw new Error(`Task ${taskId} kept changing while it was being updated`);
  }

  /** Stores `record` in place of `stored`; false when another write replaced `stored` first. */
  private async writeOver(key: string, stored: string, record: TaskRecord, ttlSeconds: number): Promise<boolean> {
    const serialized = JSON.stringify(record);
    try {
      return await this.rawRecords.setIfEquals(key, stored, serialized, { ttlSeconds });
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
      await this.rawRecords.set(key, serialized, { ttlSeconds });
      return true;
    }
  }

  async delete(taskId: string, sessionId: string): Promise<void> {
    const existing = await this.records.get(recordKey(sessionId, taskId));
    await this.records.delete(recordKey(sessionId, taskId));
    if (existing) await this.forgetDeleted(existing);
  }

  /** Deletes `record` as it was read (`stored`); false when another write replaced or removed it since. */
  private async deleteUnchanged(record: TaskRecord, stored: string): Promise<boolean> {
    const key = recordKey(record.sessionId, record.taskId);
    try {
      if (!(await this.rawRecords.deleteIfEquals(key, stored))) return false;
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
      await this.rawRecords.delete(key);
    }
    await this.forgetDeleted(record);
    return true;
  }

  private async forgetDeleted(record: TaskRecord): Promise<void> {
    // The record is gone, so a retry would find nothing: the slot is released even when the index write fails
    try {
      await (await this.loadSessionIndex()).remove(record);
    } finally {
      await this.releaseSlot(record);
    }
  }

  private async acquireSlot(record: TaskRecord, maxActive: number, ttlSeconds: number): Promise<number | undefined> {
    const owner = record.sessionId;
    const slotKeys = Array.from({ length: maxActive }, (_, slot) => slotKey(owner, slot));
    const holders = await this.slots.mget(slotKeys);
    const claimed = await this.claimFreeSlot(owner, holders, record.taskId, ttlSeconds);
    if (claimed !== undefined || !(await this.reclaimSlots(owner, holders))) return claimed;
    return this.claimFreeSlot(owner, await this.slots.mget(slotKeys), record.taskId, ttlSeconds);
  }

  private async claimFreeSlot(
    owner: string,
    holders: ReadonlyArray<string | null>,
    taskId: string,
    ttlSeconds: number,
  ): Promise<number | undefined> {
    for (const [slot, holder] of holders.entries()) {
      if (holder !== null) continue;
      const key = slotKey(owner, slot);
      await this.slots.set(key, taskId, { ttlSeconds, ifNotExists: true });
      if ((await this.slots.get(key)) === taskId) return slot;
    }
    return undefined;
  }

  /** Free slots held by finished tasks or by running ones whose worker is gone (marked failed). */
  private async reclaimSlots(owner: string, holders: ReadonlyArray<string | null>): Promise<boolean> {
    let reclaimed = false;
    for (const holderTaskId of holders) {
      if (holderTaskId === null) continue;
      const holder = await this.records.get(recordKey(owner, holderTaskId));
      if (!holder) continue;
      if (isTerminal(holder.status)) {
        await this.releaseSlot(holder);
        reclaimed = true;
        continue;
      }
      // A task that waits for the client's input has no worker any more, and is not lost
      if (holder.status !== 'working') continue;
      if (await this.isLost(holder)) {
        reclaimed = true;
        continue;
      }
      const workerPid =
        holder.executor?.host === 'cli' && isLocalWorker(holder.executor) ? holder.executor.pid : undefined;
      if (workerPid === undefined || isAlive(workerPid)) continue;
      const failed = await this.update(
        holderTaskId,
        owner,
        { status: 'failed', statusMessage: 'Task runner exited before completing the task' },
        { ifStatus: ['working'], ifPid: workerPid },
      );
      if (failed) await this.publishTerminal(failed);
      reclaimed = true;
    }
    return reclaimed;
  }

  /** Keeps the slot of a task that is kept longer, unless another task holds it by now. */
  private async keepSlot(record: TaskRecord, ttlSeconds: number): Promise<void> {
    if (record.concurrencySlot === undefined) return;
    await this.slots.expireIfEquals(slotKey(record.sessionId, record.concurrencySlot), record.taskId, ttlSeconds);
  }

  /** Best-effort: a slot left behind is reclaimed the next time its owner reaches the cap. */
  private async releaseSlot(record: TaskRecord): Promise<void> {
    if (record.concurrencySlot === undefined) return;
    try {
      await this.slots.deleteIfEquals(slotKey(record.sessionId, record.concurrencySlot), record.taskId);
    } catch (err) {
      this.logger?.warn('[StorageTaskStore] failed to release a concurrency slot', {
        taskId: record.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async list(sessionId: string, opts: { cursor?: string; pageSize?: number } = {}): Promise<TaskListPage> {
    const pageSize = Math.max(1, Math.min(opts.pageSize ?? DEFAULT_PAGE_SIZE, 500));
    // A cursor goes on in the order its first page was read in, whichever source this instance lists from
    const resumed = opts.cursor ? decodeCursor(opts.cursor) : undefined;
    const startAt = resumed?.offset ?? 0;
    const source = resumed?.source ?? this.listFrom;
    return source === 'scan'
      ? this.listFromScan(sessionId, startAt, pageSize)
      : this.listFromIndex(sessionId, startAt, pageSize);
  }

  /** A page of the session's tasks in task-id order, from a scan of every stored task key (`tasks.listFrom: 'scan'`). */
  private async listFromScan(sessionId: string, offset: number, pageSize: number): Promise<TaskListPage> {
    const matching = await this.scanSessionTaskIds(sessionId);
    const slice = matching.slice(offset, offset + pageSize);
    const tasks: TaskRecord[] = [];
    for (const taskId of slice) {
      const record = await this.get(taskId, sessionId);
      if (record) tasks.push(record);
    }
    const nextOffset = offset + slice.length;
    const page: TaskListPage = { tasks };
    if (nextOffset < matching.length) page.nextCursor = encodeCursor(nextOffset, 'scan');
    return page;
  }

  /** A page of the session's tasks in creation order, read from its index (`tasks.listFrom: 'index'`). */
  private async listFromIndex(sessionId: string, startPosition: number, pageSize: number): Promise<TaskListPage> {
    const sessionIndex = await this.loadSessionIndex();
    const indexPage = await sessionIndex.page(sessionId, startPosition, pageSize);
    // Another request is indexing the session's earlier tasks: a first page lists them from the scan
    if (!indexPage) return this.listFromScan(sessionId, 0, pageSize);
    const { tasks, endPosition, positionsUsed } = indexPage;
    const page: TaskListPage = { tasks };
    if (endPosition < positionsUsed) page.nextCursor = encodeCursor(endPosition, 'index');
    return page;
  }

  private loadSessionIndex(): Promise<TaskSessionIndex> {
    this.sessionIndex ??= import('./task-session-index.js').then(
      ({ TaskSessionIndex }) =>
        new TaskSessionIndex(
          this.storage,
          {
            records: this.records,
            recordKey,
            scanSessionTaskIds: (sessionId) => this.scanSessionTaskIds(sessionId),
            readTask: (taskId, sessionId) => this.get(taskId, sessionId),
          },
          this.maxTtlMs / 1000,
        ),
    );
    return this.sessionIndex;
  }

  /** The ids of the session's stored tasks, sorted, from every stored task key. */
  private async scanSessionTaskIds(sessionId: string): Promise<string[]> {
    const sessionPrefix = `${sessionId}:`;
    return (await this.storage.namespace(RECORDS_NAMESPACE).keys())
      .filter((key) => key.startsWith(sessionPrefix))
      .map((key) => key.slice(sessionPrefix.length))
      .sort();
  }

  async subscribeTerminal(taskId: string, _sessionId: string, cb: TaskTerminalCallback): Promise<TaskUnsubscribe> {
    const channel = TERMINAL_CHANNEL_PREFIX + taskId;
    let set = this.terminalCallbacks.get(taskId);
    if (!set) {
      set = new Set();
      this.terminalCallbacks.set(taskId, set);
    }
    set.add(cb);

    if (!this.terminalSubs.has(taskId) && this.storage.supportsPubSub()) {
      const unsubscribe = await this.storage.subscribe(channel, (message) => {
        try {
          const record = JSON.parse(message) as TaskRecord;
          const subs = this.terminalCallbacks.get(taskId);
          if (subs) {
            for (const fn of subs) {
              try {
                fn(record);
              } catch (err) {
                this.logger?.error('[StorageTaskStore] terminal callback threw', {
                  taskId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
        } catch (err) {
          this.logger?.error('[StorageTaskStore] failed to parse terminal message', {
            taskId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
      this.terminalSubs.set(taskId, unsubscribe);
    }

    const callbackSet = set;
    return async () => {
      callbackSet.delete(cb);
      if (callbackSet.size === 0) {
        this.terminalCallbacks.delete(taskId);
        const unsubscribe = this.terminalSubs.get(taskId);
        if (unsubscribe) {
          this.terminalSubs.delete(taskId);
          try {
            await unsubscribe();
          } catch {
            // best effort
          }
        }
      }
    };
  }

  async publishTerminal(record: TaskRecord): Promise<void> {
    const channel = TERMINAL_CHANNEL_PREFIX + record.taskId;
    const fanOutLocal = () => {
      const subs = this.terminalCallbacks.get(record.taskId);
      if (!subs) return;
      for (const cb of subs) {
        try {
          cb(record);
        } catch {
          // best effort — one failing subscriber mustn't starve the others
        }
      }
    };
    if (this.storage.supportsPubSub()) {
      try {
        await this.storage.publish(channel, JSON.stringify(record));
      } catch (err) {
        this.logger?.error('[StorageTaskStore] failed to publish terminal; falling back to local callbacks', {
          taskId: record.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
        // Same-process waiters must still be unblocked even if pub/sub fails.
        fanOutLocal();
      }
    } else {
      fanOutLocal();
    }
  }

  async subscribeCancel(taskId: string, sessionId: string, cb: TaskCancelCallback): Promise<TaskUnsubscribe> {
    const channel = CANCEL_CHANNEL_PREFIX + taskId;
    let set = this.cancelCallbacks.get(taskId);
    if (!set) {
      set = new Set();
      this.cancelCallbacks.set(taskId, set);
    }
    set.add(cb);

    if (!this.cancelSubs.has(taskId) && !this.storage.supportsPubSub() && this.cancelPollIntervalMs) {
      this.cancelSubs.set(taskId, this.pollForCancel(taskId, sessionId, this.cancelPollIntervalMs));
    }

    if (!this.cancelSubs.has(taskId) && this.storage.supportsPubSub()) {
      const unsubscribe = await this.storage.subscribe(channel, () => {
        const subs = this.cancelCallbacks.get(taskId);
        if (subs) {
          for (const fn of subs) {
            try {
              fn();
            } catch {
              // best effort
            }
          }
        }
      });
      this.cancelSubs.set(taskId, unsubscribe);
    }

    const callbackSet = set;
    return async () => {
      callbackSet.delete(cb);
      if (callbackSet.size === 0) {
        this.cancelCallbacks.delete(taskId);
        const unsubscribe = this.cancelSubs.get(taskId);
        if (unsubscribe) {
          this.cancelSubs.delete(taskId);
          try {
            await unsubscribe();
          } catch {
            // best effort
          }
        }
      }
    };
  }

  /** Without pub/sub, a cancel made on another instance reaches this one when the record it polls says `cancelled`. */
  private pollForCancel(taskId: string, sessionId: string, intervalMs: number): Unsubscribe {
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      this.records
        .get(recordKey(sessionId, taskId))
        .then((record) => {
          if (record && !isTerminal(record.status)) return;
          clearInterval(timer);
          if (record?.status === 'cancelled') this.fanOutCancel(taskId);
        })
        .catch((error: unknown) =>
          this.logger?.warn('[StorageTaskStore] failed to check a task for a cancel', {
            taskId,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
        .finally(() => {
          polling = false;
        });
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
    return async () => clearInterval(timer);
  }

  private fanOutCancel(taskId: string): void {
    const subs = this.cancelCallbacks.get(taskId);
    if (!subs) return;
    for (const fn of subs) {
      try {
        fn();
      } catch {
        // best effort
      }
    }
  }

  async publishCancel(taskId: string, _sessionId: string): Promise<void> {
    if (!this.storage.supportsPubSub()) {
      this.fanOutCancel(taskId);
      return;
    }
    try {
      await this.storage.publish(CANCEL_CHANNEL_PREFIX + taskId, '1');
    } catch (err) {
      this.logger?.error('[StorageTaskStore] failed to publish cancel; falling back to local callbacks', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      // Same-process cancel subscribers still need to fire when pub/sub fails.
      this.fanOutCancel(taskId);
    }
  }

  async destroy(): Promise<void> {
    for (const unsubscribe of this.terminalSubs.values()) {
      try {
        await unsubscribe();
      } catch {
        // best effort
      }
    }
    for (const unsubscribe of this.cancelSubs.values()) {
      try {
        await unsubscribe();
      } catch {
        // best effort
      }
    }
    this.terminalSubs.clear();
    this.cancelSubs.clear();
    this.terminalCallbacks.clear();
    this.cancelCallbacks.clear();
  }
}

// Cursor encoding uses cross-platform base64url so the task store works under
// Node, browser, Deno, Bun, and edge runtimes (Buffer is not available everywhere).
/** A page's cursor names where it read: an offset in task-id order (`scan`) or an index position (`index`). */
function encodeCursor(offset: number, source: TaskListSource): string {
  return base64urlEncode(new TextEncoder().encode(JSON.stringify({ offset, source })));
}

/** A cursor without a source came from a scan, as every cursor up to 1.12.2 did. */
function decodeCursor(cursor: string): { offset: number; source: TaskListSource } {
  try {
    const bytes = base64urlDecode(cursor);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed?.offset === 'number' && parsed.offset >= 0 && Number.isInteger(parsed.offset)) {
      return { offset: parsed.offset, source: parsed.source === 'index' ? 'index' : 'scan' };
    }
  } catch {
    // fall through
  }
  return { offset: 0, source: 'scan' };
}
