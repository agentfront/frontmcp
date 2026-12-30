/**
 * CLI task runner — spawns a detached worker process that executes the tool
 * and writes the terminal outcome back to the persistent store.
 *
 * The worker is launched via `frontmcp __run-task <taskId>` using either:
 *   1. An explicit `tasks.cliRunnerCommand` override, or
 *   2. The currently-running executable (`argv[0]` + `argv[1]`),
 *   3. Falling back to `node <entrypoint>`.
 *
 * Cancellation uses `process.kill(pid, SIGTERM)`. The worker is expected to
 * observe the signal via the AbortSignal surfaced on `ToolContext.signal`.
 *
 * Workers are spawned owned under {@link TASK_WORKER_MARKER}, so one whose
 * server is gone can be stopped with `reapOrphans(TASK_WORKER_MARKER)`.
 *
 * @module task/helpers/cli-task-runner
 */

// `spawnOwned` loads `child_process` lazily inside `@frontmcp/utils` so this module can be
// imported by the main SDK barrel in V8-isolate builds (Cloudflare Workers,
// Deno Deploy) without their bundlers eagerly pulling in `node:child_process`.
// The runner can only execute on Node runtimes — spawning outside Node
// throws via `assertNode` inside utils.
import type { SemaphoreTicket } from '@frontmcp/guard';
import { getHostname, spawnOwned, type OwnedProcess } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common';
import { ErrorHandler } from '../../errors';
import { toolCallErrorResult } from '../../transport/mcp-handlers/call-tool-error.utils';
import type { TaskStore } from '../store';
import { isTerminal, type TaskRecord } from '../task.types';
import { isAlive, isLocalWorker } from './process-liveness';
import type { SpawnContext, TaskRunner } from './task-runner.types';

export interface CliTaskRunnerCommand {
  exe: string;
  args?: string[];
}

export interface CliTaskRunnerDeps {
  store: TaskStore;
  /** Explicit command override. When omitted, the runner uses `argv[0]`+`argv[1]`. */
  command?: CliTaskRunnerCommand;
  logger?: FrontMcpLogger;
  /**
   * Takes the place of a run in the server's limits, and rejects when one refuses it; the ticket gives the
   * concurrency slot back. Undefined for a server without limits.
   */
  takeLimits?: (record: TaskRecord, context: SpawnContext) => Promise<SemaphoreTicket | undefined> | undefined;
}

const RUN_TASK_SUBCOMMAND = '__run-task';
const RUN_TASK_ENV_VAR = 'FRONTMCP_RUN_TASK_ID';
/** The `spawnOwned` marker of task workers, for `reapOrphans(TASK_WORKER_MARKER)`. */
const TASK_WORKER_MARKER = 'frontmcp-task';

export class CliTaskRunner implements TaskRunner {
  readonly kind = 'cli' as const;

  constructor(private readonly deps: CliTaskRunnerDeps) {}

  async run(record: TaskRecord, context: SpawnContext): Promise<void> {
    const place = this.deps.takeLimits?.(record, context);
    // Not awaited: the call that created the task is answered at once, also while its run waits for a slot
    if (place) void this.runInPlace(record, place);
    else await this.recordWorker(record, this.spawnWorker(record));
  }

  /** Runs the task once it has its place in the server's limits, which it keeps until its worker ended. */
  private async runInPlace(record: TaskRecord, place: Promise<SemaphoreTicket | undefined>): Promise<void> {
    try {
      const ticket = await place;
      const giveBack = () =>
        void ticket?.release().catch((error: unknown) => {
          this.deps.logger?.warn('[CliTaskRunner] failed to release the slot', { taskId: record.taskId, error });
        });
      let child: OwnedProcess['child'] | undefined;
      try {
        const current = await this.deps.store.get(record.taskId, record.sessionId);
        // Not when it was cancelled or expired while it waited
        if (current && !isTerminal(current.status)) child = this.spawnWorker(record);
      } finally {
        if (child) child.once('exit', giveBack).once('error', giveBack);
        else giveBack();
      }
      if (child) await this.recordWorker(record, child);
    } catch (error) {
      await this.markRefused(record, error);
    }
  }

  private spawnWorker(record: TaskRecord): OwnedProcess['child'] {
    const { exe, args } = this.resolveCommand();
    const fullArgs = [...args, RUN_TASK_SUBCOMMAND, record.taskId];

    this.deps.logger?.info('[CliTaskRunner] spawning detached worker', {
      taskId: record.taskId,
      exe,
      args: fullArgs,
    });

    const { child } = spawnOwned(exe, fullArgs, {
      marker: TASK_WORKER_MARKER,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, [RUN_TASK_ENV_VAR]: record.taskId },
    });

    // Node emits 'error' on ENOENT / EACCES etc. Without a listener this becomes
    // an uncaught exception. Mark the task failed so a polling client sees a
    // terminal state instead of a record stuck in `working`.
    child.on('error', (err) => {
      this.deps.logger?.error('[CliTaskRunner] worker spawn failed', {
        taskId: record.taskId,
        exe,
        error: err instanceof Error ? err.message : String(err),
      });
      void this.markBootstrapFailure(record, err instanceof Error ? err.message : String(err));
    });

    // Let the parent exit independently of the child.
    child.unref();
    return child;
  }

  private async recordWorker(record: TaskRecord, child: OwnedProcess['child']): Promise<void> {
    if (typeof child.pid !== 'number') {
      const reason = 'spawn produced no PID';
      this.deps.logger?.error('[CliTaskRunner] worker spawn failed', { taskId: record.taskId, reason });
      await this.markBootstrapFailure(record, reason);
      return;
    }

    await this.deps.store.update(record.taskId, record.sessionId, {
      executor: {
        host: 'cli',
        pid: child.pid,
        spawnedAt: new Date().toISOString(),
        hostname: getHostname(),
      },
    });
  }

  /**
   * Transition a task to `failed` when we couldn't even get a worker off the
   * ground. Publishes the terminal event so any `tasks/result` waiter is
   * unblocked, and is best-effort (a failing store write is only logged).
   */
  private async markBootstrapFailure(record: TaskRecord, reason: string): Promise<void> {
    await this.markFailed(record, {
      statusMessage: `Task runner failed to start worker: ${reason}`,
      outcome: { kind: 'error', error: { code: -32603, message: reason } },
    });
  }

  /** Ends a task that a limit refused with the error result of an inline call. */
  private async markRefused(record: TaskRecord, error: unknown): Promise<void> {
    const { logger } = this.deps;
    const toolName = String(record.request.params['name']);
    await this.markFailed(record, {
      statusMessage: 'Tool execution returned isError: true',
      outcome: {
        kind: 'ok',
        data: toolCallErrorResult(error, { errorHandler: new ErrorHandler({ logger }), toolName }),
      },
    });
  }

  private async markFailed(
    record: TaskRecord,
    end: Required<Pick<TaskRecord, 'statusMessage' | 'outcome'>>,
  ): Promise<void> {
    try {
      const failed = await this.deps.store.update(record.taskId, record.sessionId, { status: 'failed', ...end });
      if (failed) {
        try {
          await this.deps.store.publishTerminal(failed);
        } catch {
          // best effort — already logged by the store
        }
      }
    } catch (err) {
      this.deps.logger?.warn?.('[CliTaskRunner] bootstrap-failure bookkeeping write failed', {
        taskId: record.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async cancel(record: TaskRecord): Promise<void> {
    const executor = record.executor;
    const pid = executor?.pid;
    if (executor && !isLocalWorker(executor)) {
      this.deps.logger?.debug?.('[CliTaskRunner] cancel: the worker runs on another host; not signalling it', {
        taskId: record.taskId,
        pid,
        hostname: executor.hostname,
      });
      return;
    }
    if (!pid || !isAlive(pid)) {
      this.deps.logger?.debug?.('[CliTaskRunner] cancel: worker already dead', {
        taskId: record.taskId,
        pid,
      });
      return;
    }
    try {
      process.kill(pid, 'SIGTERM');
      this.deps.logger?.info('[CliTaskRunner] sent SIGTERM to worker', { taskId: record.taskId, pid });
    } catch (err) {
      // Treat a missing process as success — the runner is already gone.
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ESRCH') {
        this.deps.logger?.warn('[CliTaskRunner] failed to SIGTERM worker', {
          taskId: record.taskId,
          pid,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private resolveCommand(): { exe: string; args: string[] } {
    const explicit = this.deps.command;
    if (explicit) return { exe: explicit.exe, args: [...(explicit.args ?? [])] };
    // argv[0] is typically node; argv[1] the entrypoint script. Re-invoke
    // ourselves so the worker loads the same app config as the parent.
    const exe = process.argv[0] ?? 'node';
    const entry = process.argv[1];
    if (!entry) {
      throw new Error(
        '[CliTaskRunner] cannot resolve worker command: process.argv[1] is empty and no `tasks.cliRunnerCommand` override was set',
      );
    }
    // Node can't execute TypeScript sources directly. When the parent is
    // running under tsx (entry ends in .ts / .tsx / .mts / .cts), re-invoke
    // via `npx tsx` so the worker boots the same code path.
    if (/\.(ts|tsx|mts|cts)$/i.test(entry)) {
      return { exe: 'npx', args: ['tsx', entry] };
    }
    return { exe, args: [entry] };
  }
}

export { RUN_TASK_SUBCOMMAND, RUN_TASK_ENV_VAR, TASK_WORKER_MARKER };
