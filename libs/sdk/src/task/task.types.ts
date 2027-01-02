/**
 * Task types for MCP 2025-11-25 background tasks support.
 *
 * See: https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks
 *
 * All protocol-facing Zod schemas are re-exported from `@frontmcp/protocol`,
 * which is the single boundary between FrontMCP internals and the upstream
 * MCP protocol package. This module defines the server-side record shape
 * used by the TaskStore and runtime.
 *
 * @module task/task.types
 */

import type { MachineClientRef } from '@frontmcp/auth';
import type { CallToolResult, TaskStatus } from '@frontmcp/protocol';

import type { HandOverTimes } from '../background-run/background-run.types';
import type { RedisOptionsInput } from '../common';
import type { CallSurface } from '../common/availability';

/**
 * Default task configuration values, used when the server doesn't set them
 * and clients don't request specific values.
 */
export const TASK_DEFAULTS = {
  defaultTtlMs: 3_600_000, // 1 hour
  maxTtlMs: 86_400_000, // 24 hours
  minTtlMs: 1_000, // a shorter requested ttl is raised to this
  defaultPollIntervalMs: 2_000,
  maxConcurrentPerSession: 16,
} as const;

/**
 * Where `tasks/list` reads a session's tasks: `'index'` (the default since 1.13) the per-session index every task write
 * keeps, `'scan'` every stored task key. A task an instance from before the index writes has no index entry, so a
 * deployment upgrading from such a version lists from `'scan'` until every instance writes the index.
 */
export type TaskListSource = 'scan' | 'index';

/** Upper bound of `tasks.maxConcurrentPerSession`: a capped task creation reads that many slot keys in one MGET. */
export const MAX_CONCURRENT_TASKS_PER_SESSION = 1000;

/**
 * The `io.modelcontextprotocol/related-task` _meta key per MCP spec.
 */
export const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task' as const;

/**
 * The JSON-RPC shape we persist when the underlying request completed with an
 * error. `tasks/result` MUST return exactly this error to the client.
 */
export interface TaskJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * Terminal outcome of a task, captured once the underlying request finishes.
 * `kind` discriminates between a successful result payload (for a tools/call task
 * this is a `CallToolResult`) and a JSON-RPC error.
 */
export type TaskOutcome = { kind: 'ok'; data: CallToolResult } | { kind: 'error'; error: TaskJsonRpcError };

/**
 * The record persisted in the TaskStore. Keyed by `(sessionId, taskId)`.
 *
 * `status` follows the MCP lifecycle: `working` ↔ `input_required` → terminal
 * (`completed` | `failed` | `cancelled`). Transitions are enforced at the
 * flow/runtime layer, not by the store.
 */
export interface TaskRecord {
  /** Cryptographically-secure, receiver-generated identifier. */
  taskId: string;

  /** Auth context binding — tasks are only visible within their owning session. */
  sessionId: string;

  /** Current state of the task execution. */
  status: TaskStatus;

  /** Optional human-readable status string (used for failures, cancellations). */
  statusMessage?: string;

  /** ISO 8601 timestamp when the task was created. */
  createdAt: string;

  /** ISO 8601 timestamp of the last state transition. */
  lastUpdatedAt: string;

  /**
   * Task lifetime in milliseconds from creation. `null` means unlimited (server
   * may still delete at its discretion). The receiver MAY clamp a client's
   * requested TTL down to `TasksConfig.maxTtlMs`. A task that runs longer is
   * kept, and counted against `maxConcurrentPerSession`, until it ends.
   */
  ttlMs: number | null;

  /** Suggested polling interval in milliseconds (hint to the client). */
  pollIntervalMs?: number;

  /** Absolute epoch ms after which the store may delete this record; a running task moves it on (`task-keeping.ts`). */
  expiresAt: number;

  /**
   * The JSON-RPC method + params this task is wrapping. Only `tools/call` is
   * supported in this iteration (see roadmap).
   */
  request: {
    method: 'tools/call';
    params: Record<string, unknown>;
  };

  /**
   * The scope that created the task. A detached CLI worker runs the task through that scope, so a
   * standalone app's task reaches that app's tools. Records written by earlier releases have none
   * and run through the primary scope.
   */
  scopeId?: string;

  /**
   * The surface (`availableWhen.surface`) of the call that created the task. A detached CLI worker
   * runs the task on it, so the tool and what it does for the caller are judged as in that call.
   * Records written by earlier releases have none and run as in-process dispatch.
   */
  surface?: CallSurface;

  /**
   * The skills active in the session when the call created the task, as `SkillSessionManager.exportSession` writes them.
   * A detached CLI worker holds the calls the tool makes to them, whatever the session activates later. None when no
   * skill was active.
   */
  skillSession?: string;

  /**
   * The Workload Identity Provider entry of an owner that is a WAG principal: the token's `wag.entry` and the
   * provider's issuer. A `tasks/update` does not resume the task once the entry is disabled or removed.
   * @experimental
   */
  workload?: { entry: string; issuer: string };

  /** The client of an owner that acts for itself. A `tasks/update` does not resume the task once it changed or is gone. */
  client?: MachineClientRef;

  /**
   * Populated once `status` reaches a terminal state. Undefined while the task
   * is `working` or `input_required`.
   */
  outcome?: TaskOutcome;

  /**
   * Progress token carried from the request's `_meta`. Remains valid for the
   * duration of the task per spec.
   */
  progressToken?: string | number;

  /**
   * Server→client requests the task is blocked on, set when `status` is
   * `input_required` (tasks extension, protocol 2026-07-28).
   *
   * The client reads these from `tasks/get` and answers them with
   * `tasks/update` — the task equivalent of the MRTR round trip.
   */
  inputRequests?: Record<string, { method: string; params?: Record<string, unknown> }>;

  /**
   * Answers accumulated from `tasks/update` calls, keyed the same way as
   * {@link inputRequests}. Replayed into the tool when the task resumes.
   */
  inputResponses?: Record<string, Record<string, unknown>>;

  /**
   * The keys of what the task asked before it last resumed, answered or not (internal, never sent to clients): they
   * tell the worker that paused the task from the one that went on with it.
   */
  askedInputs?: string[];

  /**
   * What the task's request for input carries to the run that answers it (see `MrtrExchange.carry`), as a
   * `requestState` does for a request without a task (internal, never sent to clients).
   */
  carriedValues?: Record<string, string>;

  /**
   * How often the task was handed over to a Durable Object that runs it (internal, never sent to clients): only the
   * run of the last hand-over starts and writes the task.
   */
  handOver?: number;

  /** The key-value store's concurrency slot for this task (internal, never sent to clients). */
  concurrencySlot?: number;

  /**
   * Identifies the runtime executing the task so we can orphan-detect and
   * cross-process cancel.
   *
   * - `host: 'in-process'` — the same Node server that created the task. It moves `endsBy` on while the task runs.
   * - `host: 'cli'`        — a detached child process spawned by `CliTaskRunner`.
   *   `pid` is the child's PID; `spawnedAt` the launch timestamp.
   * - `host: 'durable-object'` — an object the run was handed over to (see {@link handOver}).
   */
  executor?: HandOverTimes & {
    host: 'in-process' | 'cli' | 'durable-object';
    pid?: number;
    spawnedAt?: string;
    /** Name of the machine running the CLI worker; its `pid` is probed or signalled only from that machine. */
    hostname?: string;
  };
}

/**
 * Projection of a TaskRecord to the MCP `Task` wire shape (what `tasks/get`,
 * `tasks/list`, and `CreateTaskResult.task` return).
 */
export interface TaskWireShape {
  taskId: string;
  status: TaskStatus;
  ttl: number | null;
  createdAt: string;
  lastUpdatedAt: string;
  pollInterval?: number;
  statusMessage?: string;
}

export function toWireShape(record: TaskRecord): TaskWireShape {
  const wire: TaskWireShape = {
    taskId: record.taskId,
    status: record.status,
    ttl: record.ttlMs,
    createdAt: record.createdAt,
    lastUpdatedAt: record.lastUpdatedAt,
  };
  if (record.pollIntervalMs !== undefined) wire.pollInterval = record.pollIntervalMs;
  if (record.statusMessage !== undefined) wire.statusMessage = record.statusMessage;
  return wire;
}

export function isTerminal(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/**
 * Server-side configuration for the tasks subsystem. Wired in `@FrontMcp({ tasks: ... })`.
 */
export interface TasksConfig {
  /** Enable tasks. Defaults to true when any tool declares execution.taskSupport. */
  enabled?: boolean;

  /** Default TTL (ms) when the client doesn't request one. */
  defaultTtlMs?: number;

  /** Hard cap on TTL; client-requested values above this are clamped down. */
  maxTtlMs?: number;

  /** Suggested poll interval reported to clients. */
  defaultPollIntervalMs?: number;

  /** Unfinished tasks a caller may have at once (per session, or per subject under 2026-07-28); default 16, at most 1000. */
  maxConcurrentPerSession?: number;

  /** Key prefix for the store. Default: 'mcp:task:'. */
  keyPrefix?: string;

  /**
   * Redis/Upstash backend options. When set, the task store is backed by the
   * `@frontmcp/utils` storage abstraction in pub/sub-capable mode, suitable for
   * multi-node HA deployments. Mutually exclusive with `sqlite`.
   */
  redis?: RedisOptionsInput;

  /**
   * Throw at startup instead of warning when the runtime cannot run tasks
   * reliably (edge/serverless with the in-process runner). Default `false`.
   */
  strict?: boolean;

  /**
   * Runner selection:
   *  - `'in-process'` (default): tasks run on the current Node event loop.
   *    Ideal for long-lived servers. On Vercel a task goes on after the
   *    answer; on another serverless platform the fetch handler needs its `waitUntil`.
   *  - `'cli'`: tasks run in a detached child process spawned by the current
   *    executable. Required when the parent process cannot guarantee it'll
   *    outlive the task (short-lived CLI hosts, per-request serverless with
   *    a queue fronting it, etc.). MUST pair with a persistent `tasks.sqlite`
   *    or `tasks.redis` backend so the worker and host can read each other's
   *    state. A server takes the run's place in its rate and concurrency
   *    limits before it starts the worker.
   */
  runner?: 'in-process' | 'cli';

  /**
   * SQLite task-store options. When set, the task store is backed by SQLite
   * instead of the default @frontmcp/utils memory/Redis/Upstash storage.
   * This is the only option that survives across CLI invocations.
   */
  sqlite?: {
    /** Path to the SQLite database file. */
    path: string;
    /** Optional encryption secret (derives AES-256 key). */
    encryption?: { secret: string; earlierValues?: 'refuse' | 'rewrite' };
    /** Enable WAL journal mode. Default: `true`. */
    walMode?: boolean;
    /** Periodic TTL cleanup interval in ms. Default: 60000. */
    ttlCleanupIntervalMs?: number;
    /** Ms to wait for a lock held by another process before `SQLITE_BUSY`. Default: 5000. */
    busyTimeoutMs?: number;
  };

  /**
   * Command used by the CLI task runner to spawn detached child processes.
   * When unset, the runner attempts to re-invoke the currently-running
   * executable (`process.argv[0]` + `process.argv[1]`).
   *
   * Override when the FrontMCP entrypoint isn't on the default argv — e.g.,
   * in tests or bundled CLI distributions.
   *
   * Example:
   * ```ts
   * cliRunnerCommand: { exe: 'node', args: ['./dist/server.js'] }
   * ```
   */
  cliRunnerCommand?: {
    exe: string;
    args?: string[];
  };
}
