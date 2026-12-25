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
 * A worker holds none of the server's limits for the task's own call: the server takes the run's place in them before
 * it spawns the worker, and gives the concurrency slot back once the worker ended.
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
import type { TaskStore } from '../store';
import type { TaskUpdateCondition } from '../store/task.store';
import { isTerminal, type TaskRecord } from '../task.types';
import { isAlive, isLocalWorker } from './process-liveness';
import { endOfRun, failedRunOutcome } from './run-outcome';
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
/** `1` for a worker of a server with limits, which holds the other tools the task's tool calls to them. */
const RUN_TASK_LIMITS_ENV_VAR = 'FRONTMCP_RUN_TASK_LIMITS';
/** The `spawnOwned` marker of task workers, for `reapOrphans(TASK_WORKER_MARKER)`. */
const TASK_WORKER_MARKER = 'frontmcp-task';

export class CliTaskRunner implements TaskRunner {
  readonly kind = 'cli' as const;

  constructor(private readonly deps: CliTaskRunnerDeps) {}

  async run(record: TaskRecord, context: SpawnContext): Promise<void> {
    const place = this.deps.takeLimits?.(record, context);
    // Not awaited: the call that created the task is answered at once, also while its run waits for a slot
    if (place) void this.runInPlace(record, place);
    else await this.recordOrWatch(record, this.spawnWorker(record));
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
        if (current && !isTerminal(current.status)) child = this.spawnWorker(record, true);
      } finally {
        if (child) child.once('exit', giveBack).once('error', giveBack);
        else giveBack();
      }
      if (child) await this.recordOrWatch(record, child);
    } catch (error) {
      await this.markFailed(record, error);
    }
  }

  private spawnWorker(record: TaskRecord, limited = false): OwnedProcess['child'] {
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
      env: {
        ...process.env,
        [RUN_TASK_ENV_VAR]: record.taskId,
        [RUN_TASK_LIMITS_ENV_VAR]: limited ? '1' : '0',
      },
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
      void this.markFailed(record, err);
    });

    // Let the parent exit independently of the child.
    child.unref();
    return child;
  }

  /**
   * Records the worker of the task, which runs from here on: the worker writes how it ended, also when the store fails
   * now. One without a record is watched, since nobody else finds out that it ended.
   */
  private async recordOrWatch(record: TaskRecord, worker: OwnedProcess['child']): Promise<void> {
    try {
      await this.recordWorker(record, worker);
    } catch (error: unknown) {
      this.deps.logger?.warn('[CliTaskRunner] failed to record the worker', { taskId: record.taskId, error });
      const failUnended = () => void this.failUnended(record);
      if (worker.exitCode !== null || worker.signalCode !== null) failUnended();
      else worker.once('exit', failUnended);
    }
  }

  private async recordWorker(record: TaskRecord, child: OwnedProcess['child']): Promise<void> {
    if (typeof child.pid !== 'number') {
      const reason = 'spawn produced no PID';
      this.deps.logger?.error('[CliTaskRunner] worker spawn failed', { taskId: record.taskId, reason });
      await this.markFailed(record, new Error(reason));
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
   * Fails the run of `record` once its worker ended, unless the worker wrote an outcome or paused the task: one that
   * waits for the client's input needs no worker, and once it got the input, another worker runs it. The write
   * checks that the task runs too, so it holds also when the store cannot be read now.
   */
  private async failUnended(record: TaskRecord): Promise<void> {
    const pausesOf = ({ askedInputs = [] }: TaskRecord) => askedInputs.length;
    const current = await this.deps.store.get(record.taskId, record.sessionId).catch(() => undefined);
    // One that waits may get its input, and another worker, before the write
    if (current && (current.status !== 'working' || pausesOf(current) !== pausesOf(record))) return;
    await this.markFailed(record, new Error('the worker ended without an outcome'), { ifStatus: ['working'] });
  }

  /**
   * Transition a task to `failed` when no worker ran it to its end: a limit refused the run, we couldn't get a worker
   * off the ground, or one that has no record ended. Its outcome is the answer an inline call gets. Publishes the
   * terminal event so any `tasks/result` waiter is unblocked, and is best-effort (a failing store write is only logged).
   */
  private async markFailed(record: TaskRecord, error: unknown, condition?: TaskUpdateCondition): Promise<void> {
    try {
      const outcome = failedRunOutcome(error, record.request.params, this.deps.logger);
      const failed = await this.deps.store.update(record.taskId, record.sessionId, endOfRun(outcome), condition);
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

export { RUN_TASK_SUBCOMMAND, RUN_TASK_ENV_VAR, RUN_TASK_LIMITS_ENV_VAR, TASK_WORKER_MARKER };
