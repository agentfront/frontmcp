/**
 * SQLite Task Store
 *
 * Implements the FrontMCP `TaskStore` interface on top of better-sqlite3.
 * Suitable for single-host deployments — including the CLI runner — where
 * tasks outlive a single HTTP or stdio session but don't need cross-node
 * pub/sub. Pub/sub is served by an in-process EventEmitter (same pattern as
 * SqliteElicitationStore).
 *
 * Schema:
 * ```sql
 * CREATE TABLE IF NOT EXISTS mcp_tasks (
 *   task_id       TEXT PRIMARY KEY,
 *   session_id    TEXT NOT NULL,
 *   status        TEXT NOT NULL,
 *   expires_at    INTEGER NOT NULL,
 *   created_at    INTEGER NOT NULL,
 *   updated_at    INTEGER NOT NULL,
 *   executor_pid  INTEGER,
 *   record_json   TEXT NOT NULL
 * );
 * ```
 *
 * @module storage-sqlite/sqlite-task.store
 */

import { EventEmitter } from 'node:events';

import { getHostname } from '@frontmcp/utils';

import { rewriteEarlierValues } from './earlier-values';
import {
  decryptValue,
  deriveEncryptionKey,
  encryptValue,
  SqliteEarlierValueError,
  type SqliteRowIdentity,
} from './encryption';
import { withBusyRetry } from './open-database';
import { acquireConnection, type SqliteConnection } from './sqlite-connection';
import type { SqliteDatabase, SqliteStatement } from './sqlite-driver';
import type { SqliteStorageOptions } from './sqlite.options';

// ───────────────────────────────────────────────────────────────
// Interface (mirrored from @frontmcp/sdk to avoid a circular dep)
// ───────────────────────────────────────────────────────────────

export interface TaskJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type TaskOutcome = { kind: 'ok'; data: unknown } | { kind: 'error'; error: TaskJsonRpcError };

export type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

export interface TaskRecord {
  taskId: string;
  sessionId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  expiresAt: number;
  request: { method: 'tools/call'; params: Record<string, unknown> };
  outcome?: TaskOutcome;
  /** What the task asks its client for, by key (protocol 2026-07-28). */
  inputRequests?: Record<string, unknown>;
  progressToken?: string | number;
  executor?: {
    host: 'in-process' | 'cli';
    pid?: number;
    spawnedAt?: string;
    /** Name of the machine running the CLI worker; its `pid` is probed or signalled only from that machine. */
    hostname?: string;
    /** Until when (epoch ms) a server says that it runs the task; it moves this on while it does. */
    endsBy?: number;
  };
}

/** A condition on the stored record that `update()` checks in the same step as its write. */
export interface TaskUpdateCondition {
  ifStatus?: readonly TaskStatus[];
  /** The task must ask at least one of these input requests. */
  ifAsked?: readonly string[];
}

export type TaskTerminalCallback = (record: TaskRecord) => void;
export type TaskCancelCallback = () => void;
export type TaskUnsubscribe = () => Promise<void>;
export interface TaskListPage {
  tasks: TaskRecord[];
  nextCursor?: string;
}

export interface TaskStoreInterface {
  create(record: TaskRecord): Promise<void>;
  createWithinLimit(record: TaskRecord, maxActive: number): Promise<boolean>;
  get(taskId: string, sessionId: string): Promise<TaskRecord | null>;
  update(
    taskId: string,
    sessionId: string,
    patch: Partial<TaskRecord>,
    condition?: TaskUpdateCondition,
  ): Promise<TaskRecord | null>;
  delete(taskId: string, sessionId: string): Promise<void>;
  list(sessionId: string, opts?: { cursor?: string; pageSize?: number }): Promise<TaskListPage>;
  subscribeTerminal(taskId: string, sessionId: string, cb: TaskTerminalCallback): Promise<TaskUnsubscribe>;
  publishTerminal(record: TaskRecord): Promise<void>;
  subscribeCancel(taskId: string, sessionId: string, cb: TaskCancelCallback): Promise<TaskUnsubscribe>;
  publishCancel(taskId: string, sessionId: string): Promise<void>;
  destroy?(): Promise<void>;
}

// ───────────────────────────────────────────────────────────────
// Logger shim — avoids depending on @frontmcp/sdk from this package.
// ───────────────────────────────────────────────────────────────

export interface SqliteTaskLogger {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
  error?: (message: string, meta?: Record<string, unknown>) => void;
}

// ───────────────────────────────────────────────────────────────
// Orphan-detection hook
// ───────────────────────────────────────────────────────────────

/** Returns `true` if the process with the given PID is alive. */
export type ProcessLivenessProbe = (pid: number) => boolean;

const defaultLivenessProbe: ProcessLivenessProbe = (pid) => {
  try {
    // Signal 0 sends nothing but throws ESRCH if the PID is dead.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ───────────────────────────────────────────────────────────────
// Store
// ───────────────────────────────────────────────────────────────

export interface SqliteTaskStoreOptions extends SqliteStorageOptions {
  logger?: SqliteTaskLogger;
  /**
   * Override the PID liveness check (primarily for tests).
   * Defaults to `process.kill(pid, 0)` semantics.
   */
  livenessProbe?: ProcessLivenessProbe;
}

const DEFAULT_PAGE_SIZE = 50;
const MAX_UPDATE_ATTEMPTS = 8;
/** How long after its last moment a server still counts as running a task, as in the SDK's other task stores. */
const LOST_TASK_MARGIN_MS = 60_000;
const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);

interface TaskRow {
  task_id: string;
  session_id: string;
  status: TaskStatus;
  expires_at: number;
  created_at: number;
  updated_at: number;
  executor_pid: number | null;
  record_json: string;
}

/** The row of a task, as its encrypted record is bound to it. */
function rowIdentity(taskId: string, sessionId: string, status: TaskStatus, expiresAt: number): SqliteRowIdentity {
  return ['mcp_tasks', taskId, sessionId, status, expiresAt];
}

interface Prepared {
  insert: SqliteStatement;
  insertWithinLimit: SqliteStatement;
  running: SqliteStatement;
  get: SqliteStatement;
  update: SqliteStatement;
  del: SqliteStatement;
  delUnchanged: SqliteStatement;
  listBySession: SqliteStatement;
  countBySession: SqliteStatement;
  cleanup: SqliteStatement;
}

export class SqliteTaskStore implements TaskStoreInterface {
  private readonly connection: SqliteConnection;
  private readonly db: SqliteDatabase;
  private readonly emitter = new EventEmitter();
  private readonly logger?: SqliteTaskLogger;
  private readonly liveness: ProcessLivenessProbe;
  private readonly cleanupTimer: ReturnType<typeof setInterval> | null;
  /**
   * AES-256-GCM key derived from `options.encryption.secret`, applied to the
   * `record_json` column on write and reversed on read. Other columns
   * (`task_id`, `session_id`, `status`, `expires_at`, `executor_pid`) are kept
   * in plaintext so the indexes remain usable.
   */
  private readonly encryptionKey: Uint8Array | null = null;
  private stmts: Prepared | null = null;

  constructor(options: SqliteTaskStoreOptions) {
    this.connection = acquireConnection(options.path, 'SqliteTaskStore', {
      busyTimeoutMs: options.busyTimeoutMs,
      walMode: options.walMode !== false,
    });
    this.db = this.connection.db;

    this.logger = options.logger;
    this.liveness = options.livenessProbe ?? defaultLivenessProbe;
    if (options.encryption?.secret) {
      this.encryptionKey = deriveEncryptionKey(options.encryption.secret);
    }
    this.emitter.setMaxListeners(200);

    try {
      withBusyRetry(() => this.initSchema());
      const identityOf = (row: TaskRow) => rowIdentity(row.task_id, row.session_id, row.status, row.expires_at);
      const warn = options.logger?.warn?.bind(options.logger);
      rewriteEarlierValues(
        this.db,
        this.encryptionKey,
        options,
        { table: 'mcp_tasks', column: 'record_json', columns: 'task_id, session_id, status, expires_at', identityOf },
        'SqliteTaskStore',
        warn && { warn },
      );
      this.prepareStatements();
    } catch (error) {
      this.connection.release();
      throw error;
    }

    const cleanupInterval = options.ttlCleanupIntervalMs ?? 60_000;
    if (cleanupInterval > 0) {
      this.cleanupTimer = setInterval(() => this.purgeExpired(), cleanupInterval);
      this.cleanupTimer.unref?.();
    } else {
      this.cleanupTimer = null;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_tasks (
        task_id       TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL,
        status        TEXT NOT NULL,
        expires_at    INTEGER NOT NULL,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        executor_pid  INTEGER,
        record_json   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_tasks_session  ON mcp_tasks (session_id);
      CREATE INDEX IF NOT EXISTS idx_mcp_tasks_status   ON mcp_tasks (status);
      CREATE INDEX IF NOT EXISTS idx_mcp_tasks_expires  ON mcp_tasks (expires_at);
    `);
  }

  private prepareStatements(): void {
    // A task of an earlier version does not open, so it takes no place among its owner's tasks
    const opens = this.encryptionKey ? "AND substr(record_json, 1, 3) = 'v2:' " : '';
    this.stmts = {
      insert: this.db.prepare(
        'INSERT INTO mcp_tasks (task_id, session_id, status, expires_at, created_at, updated_at, executor_pid, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      // One statement, so the count and the insert are atomic across every process sharing the file.
      insertWithinLimit: this.db.prepare(
        'INSERT INTO mcp_tasks (task_id, session_id, status, expires_at, created_at, updated_at, executor_pid, record_json) ' +
          'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM mcp_tasks WHERE session_id = ? ' +
          `AND status IN ('working', 'input_required') ${opens}AND expires_at > ?) < ?`,
      ),
      running: this.db.prepare(
        "SELECT * FROM mcp_tasks WHERE session_id = ? AND status = 'working' AND expires_at > ?",
      ),
      get: this.db.prepare('SELECT * FROM mcp_tasks WHERE task_id = ? AND session_id = ?'),
      update: this.db.prepare(
        'UPDATE mcp_tasks SET status = ?, expires_at = ?, updated_at = ?, executor_pid = ?, record_json = ? ' +
          'WHERE task_id = ? AND session_id = ? AND record_json = ?',
      ),
      del: this.db.prepare('DELETE FROM mcp_tasks WHERE task_id = ? AND session_id = ?'),
      delUnchanged: this.db.prepare('DELETE FROM mcp_tasks WHERE task_id = ? AND session_id = ? AND record_json = ?'),
      listBySession: this.db.prepare(
        'SELECT * FROM mcp_tasks WHERE session_id = ? AND expires_at > ? ORDER BY created_at ASC, task_id ASC LIMIT ? OFFSET ?',
      ),
      countBySession: this.db.prepare('SELECT COUNT(*) as n FROM mcp_tasks WHERE session_id = ? AND expires_at > ?'),
      cleanup: this.db.prepare('DELETE FROM mcp_tasks WHERE expires_at <= ?'),
    };
  }

  private prepared(): Prepared {
    if (!this.stmts) throw new Error('SqliteTaskStore: prepared statements not initialized');
    return this.stmts;
  }

  // ───────────────────── CRUD ─────────────────────

  async create(record: TaskRecord): Promise<void> {
    if (record.expiresAt <= Date.now()) {
      this.logger?.warn?.('[SqliteTaskStore] create: record already expired', { taskId: record.taskId });
      return;
    }
    this.prepared().insert.run(...this.rowValues(record));
  }

  /** Insert unless the owner has `maxActive` unfinished rows, after failing the ones whose worker or server died. */
  async createWithinLimit(record: TaskRecord, maxActive: number): Promise<boolean> {
    if (record.expiresAt <= Date.now()) {
      await this.create(record);
      return true;
    }
    if (this.insertWithinLimit(record, maxActive)) return true;
    if (!(await this.failOrphanedTasks(record.sessionId))) return false;
    return this.insertWithinLimit(record, maxActive);
  }

  async get(taskId: string, sessionId: string): Promise<TaskRecord | null> {
    const row = this.prepared().get.get(taskId, sessionId) as TaskRow | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) return this.deleteUnchanged(row) ? null : this.get(taskId, sessionId);
    const record = this.rowToRecord(row);
    // Orphan detection: a running task whose worker or server died is marked failed.
    return this.isOrphaned(record) ? this.failOrphan(row, record) : record;
  }

  /**
   * Writes only over the row it read, so a concurrent change from another process (a `tasks/cancel`) is never
   * overwritten: a terminal task never changes, `ifStatus` names the statuses it may change from, and `ifAsked` the
   * input requests of which it must ask one.
   */
  async update(
    taskId: string,
    sessionId: string,
    patch: Partial<TaskRecord>,
    condition: TaskUpdateCondition = {},
  ): Promise<TaskRecord | null> {
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      // Direct raw read to skip orphan detection (we're about to write).
      const row = this.prepared().get.get(taskId, sessionId) as TaskRow | undefined;
      if (!row) return null;
      if (row.expires_at <= Date.now()) {
        if (this.deleteUnchanged(row)) return null;
        continue;
      }
      const updated = this.writeOver(row, patch, condition);
      if (updated !== undefined) return updated;
    }
    throw new Error(`SqliteTaskStore: task ${taskId} kept changing while it was being updated`);
  }

  /** The record written over `row`, `null` when it may not change, or `undefined` when another write replaced `row`. */
  private writeOver(
    row: TaskRow,
    patch: Partial<TaskRecord>,
    condition: TaskUpdateCondition,
  ): TaskRecord | null | undefined {
    const { task_id: taskId, session_id: sessionId } = row;
    const existing = this.rowToRecord(row);
    if (TERMINAL_STATUSES.has(existing.status)) return null;
    if (condition.ifStatus && !condition.ifStatus.includes(existing.status)) return null;
    const asked = existing.inputRequests ?? {};
    if (condition.ifAsked && !condition.ifAsked.some((key) => Object.hasOwn(asked, key))) return null;
    const merged: TaskRecord = {
      ...existing,
      ...patch,
      taskId: existing.taskId,
      sessionId: existing.sessionId,
      createdAt: existing.createdAt,
      lastUpdatedAt: new Date().toISOString(),
    };
    if (merged.expiresAt <= Date.now()) return this.deleteUnchanged(row) ? null : undefined;
    const { changes } = this.prepared().update.run(
      merged.status,
      merged.expiresAt,
      new Date(merged.lastUpdatedAt).getTime(),
      merged.executor?.pid ?? null,
      this.serializeRecord(merged),
      taskId,
      sessionId,
      row.record_json,
    );
    return changes === 1 ? merged : undefined;
  }

  /** Deletes the task as `row` holds it; false when another write replaced or removed it since. */
  private deleteUnchanged(row: TaskRow): boolean {
    return this.prepared().delUnchanged.run(row.task_id, row.session_id, row.record_json).changes === 1;
  }

  async delete(taskId: string, sessionId: string): Promise<void> {
    this.prepared().del.run(taskId, sessionId);
  }

  async list(sessionId: string, opts: { cursor?: string; pageSize?: number } = {}): Promise<TaskListPage> {
    const pageSize = Math.max(1, Math.min(opts.pageSize ?? DEFAULT_PAGE_SIZE, 500));
    const offset = opts.cursor ? decodeCursor(opts.cursor) : 0;
    const rows = this.prepared().listBySession.all(sessionId, Date.now(), pageSize, offset) as TaskRow[];

    // Orphan-detect any non-terminal CLI-owned tasks whose worker PID has died
    // before handing the page back. Cheap: only probes the small subset that
    // plausibly needs it.
    const tasks: TaskRecord[] = [];
    for (const row of rows) {
      const record = this.listedRecord(row);
      if (!record) continue;
      tasks.push(this.isOrphaned(record) ? await this.failOrphan(row, record) : record);
    }
    const total = (this.prepared().countBySession.get(sessionId, Date.now()) as { n: number }).n;
    const page: TaskListPage = { tasks };
    if (offset + rows.length < total) {
      page.nextCursor = encodeCursor(offset + rows.length);
    }
    return page;
  }

  // ───────────────────── Pub/Sub (in-process) ─────────────────────

  async subscribeTerminal(taskId: string, _sessionId: string, cb: TaskTerminalCallback): Promise<TaskUnsubscribe> {
    const channel = `terminal:${taskId}`;
    const handler = (record: TaskRecord) => cb(record);
    this.emitter.on(channel, handler);
    return async () => {
      this.emitter.removeListener(channel, handler);
    };
  }

  async publishTerminal(record: TaskRecord): Promise<void> {
    this.emitter.emit(`terminal:${record.taskId}`, record);
  }

  async subscribeCancel(taskId: string, _sessionId: string, cb: TaskCancelCallback): Promise<TaskUnsubscribe> {
    const channel = `cancel:${taskId}`;
    const handler = () => cb();
    this.emitter.on(channel, handler);
    return async () => {
      this.emitter.removeListener(channel, handler);
    };
  }

  async publishCancel(taskId: string, _sessionId: string): Promise<void> {
    this.emitter.emit(`cancel:${taskId}`);
  }

  // ───────────────────── Misc ─────────────────────

  async destroy(): Promise<void> {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.emitter.removeAllListeners();
    try {
      this.connection.release();
    } catch {
      /* ignore */
    }
  }

  purgeExpired(): number {
    try {
      const res = this.prepared().cleanup.run(Date.now());
      return res.changes;
    } catch (err) {
      this.logger?.warn?.('[SqliteTaskStore] purgeExpired failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  /**
   * The underlying database. With a driver set by `useSqliteDriver()` it is the driver's database, which has the
   * members of `SqliteDatabase` only.
   */
  getDatabase(): SqliteDatabase {
    return this.db;
  }

  private insertWithinLimit(record: TaskRecord, maxActive: number): boolean {
    const inserted = this.prepared().insertWithinLimit.run(
      ...this.rowValues(record),
      record.sessionId,
      Date.now(),
      maxActive,
    );
    return inserted.changes === 1;
  }

  /** Mark the owner's tasks whose worker or server died as failed. Returns whether any were. */
  private async failOrphanedTasks(sessionId: string): Promise<boolean> {
    const rows = this.prepared().running.all(sessionId, Date.now()) as TaskRow[];
    let failedAny = false;
    for (const row of rows) {
      const record = this.listedRecord(row);
      if (record && this.isOrphaned(record) && TERMINAL_STATUSES.has((await this.failOrphan(row, record)).status))
        failedAny = true;
    }
    return failedAny;
  }

  /**
   * Whether the task runs and its worker or its server died. One that waits for the client's input has no worker any
   * more. A worker on another host is never probed: its PID means nothing here. A record naming no host is probed. A
   * server says how long it lives, and a run of this process, which subscribes to its cancel, is alive.
   */
  private isOrphaned(record: TaskRecord): boolean {
    const { endsBy, host } = record.executor ?? {};
    if (host === 'in-process' && record.status === 'working' && endsBy !== undefined) {
      return Date.now() > endsBy + LOST_TASK_MARGIN_MS && this.emitter.listenerCount(`cancel:${record.taskId}`) === 0;
    }
    return (
      record.status === 'working' &&
      record.executor?.host === 'cli' &&
      typeof record.executor.pid === 'number' &&
      (record.executor.hostname === undefined || record.executor.hostname === getHostname()) &&
      !this.liveness(record.executor.pid)
    );
  }

  /**
   * Ends the task as failed, unless its record changed since `row` was read, and returns the record as it is then.
   * Publishes the terminal event so `tasks/result` waiters blocked on `subscribeTerminal` wake up now.
   */
  private async failOrphan(row: TaskRow, record: TaskRecord): Promise<TaskRecord> {
    const message =
      record.executor?.host === 'in-process'
        ? 'The server that ran the task stopped before it finished. The task is not run again.'
        : 'Task runner exited before completing the task';
    const outcome = { kind: 'error' as const, error: { code: -32603, message } };
    const failed = this.writeOver(row, { status: 'failed', statusMessage: message, outcome }, {});
    if (failed) {
      await this.publishTerminal(failed);
      return failed;
    }
    const current = this.prepared().get.get(row.task_id, row.session_id) as TaskRow | undefined;
    return current ? this.rowToRecord(current) : record;
  }

  private rowValues(record: TaskRecord): [string, string, TaskStatus, number, number, number, number | null, string] {
    return [
      record.taskId,
      record.sessionId,
      record.status,
      record.expiresAt,
      new Date(record.createdAt).getTime(),
      new Date(record.lastUpdatedAt).getTime(),
      record.executor?.pid ?? null,
      this.serializeRecord(record),
    ];
  }

  /** The record of a row among others; undefined for one that an earlier version wrote, so the others are still listed. */
  private listedRecord(row: TaskRow): TaskRecord | undefined {
    try {
      return this.rowToRecord(row);
    } catch (error) {
      if (!(error instanceof SqliteEarlierValueError)) throw error;
      this.logger?.warn?.(`[SqliteTaskStore] a task was left out of a list: ${error.message}`);
      return undefined;
    }
  }

  private rowToRecord(row: TaskRow): TaskRecord {
    const plaintext = this.encryptionKey
      ? decryptValue(
          this.encryptionKey,
          row.record_json,
          rowIdentity(row.task_id, row.session_id, row.status, row.expires_at),
        )
      : row.record_json;
    return JSON.parse(plaintext) as TaskRecord;
  }

  /**
   * Serialize + optionally encrypt a TaskRecord before it lands in the DB.
   * Only the `record_json` column is encrypted; indexed columns stay plaintext, and the record is bound to them.
   */
  private serializeRecord(record: TaskRecord): string {
    const json = JSON.stringify(record);
    if (!this.encryptionKey) return json;
    const { taskId, sessionId, status, expiresAt } = record;
    return encryptValue(this.encryptionKey, json, rowIdentity(taskId, sessionId, status, expiresAt));
  }
}

// ───────────────────── Cursor (cross-platform base64url) ─────────────────────

function encodeCursor(offset: number): string {
  return toB64Url(new TextEncoder().encode(JSON.stringify({ offset })));
}

function decodeCursor(cursor: string): number {
  try {
    const bytes = fromB64Url(cursor);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed?.offset === 'number' && parsed.offset >= 0 && Number.isInteger(parsed.offset)) {
      return parsed.offset;
    }
  } catch {
    /* fall through */
  }
  return 0;
}

function toB64Url(data: Uint8Array): string {
  const b64 =
    typeof Buffer !== 'undefined'
      ? Buffer.from(data).toString('base64')
      : btoa(Array.from(data, (b) => String.fromCodePoint(b)).join(''));
  // eslint-disable-next-line regexp/no-super-linear-move -- Base64 ends in at most two `=`
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromB64Url(data: string): Uint8Array {
  let b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.codePointAt(0) ?? 0);
}
