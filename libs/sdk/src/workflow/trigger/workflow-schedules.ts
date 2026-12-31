import type { AuthoritiesContextBuilder } from '@frontmcp/auth';
import { sha256Hex, type RootStorage } from '@frontmcp/utils';

import type { ClockOfBuild, ClockTick } from '../../clock/server-clock';
import { WorkflowTriggerPrincipal, type OnReady, type ScopeEntry } from '../../common';
import { type WorkflowEntry } from '../../common/entries/workflow.entry';
import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { ownRequest } from '../../context/request-owner';
import { ranKeyOf, runDutyIfDue } from '../../duty/clocked-duty';
import { loadCronSchedule, readLedger, type CronSchedule } from '../../duty/cron-schedule';
import { describeThrown } from '../../duty/describe-thrown';
import { DutyRunner } from '../../duty/duty.runner';
import {
  isLongLivedProcess,
  leaseKey,
  leaseStorageConfig,
  nameKey,
  openLeaseStore,
  type LeaseScope,
} from '../../duty/lease-store';
import { InvalidInputError, JobNotAuthorizedError, MissingPackageError } from '../../errors';
import { WorkflowTriggerConfigError } from '../../errors/workflow.errors';
import { type JobExecutionManager } from '../../job/execution/job-execution.manager';
import { type JobRegistryInterface } from '../../job/job.registry';
import { type WorkflowRegistryInterface } from '../workflow.registry';
import { resolveWorkflowSchedule, scheduleWorkflows } from './workflow-triggers';

/** How long a schedule's lease outlives a holder that stopped renewing it. */
const SCHEDULE_LEASE_MS = 60_000;

/** How long to wait before trying again to open a lease store that failed to open: a lease holder's check interval. */
const LEASE_STORE_RETRY_MS = SCHEDULE_LEASE_MS / 3;

/** What starts the runs where no process stays up, as in a Cloudflare Worker. */
export interface ScheduleClock {
  clock: ClockOfBuild;
  /** The scope whose request, of the schedule's role, each run starts in. */
  scope: ScopeEntry;
  /** Why no background run goes on here, if none does. */
  noBackgroundRuns?: string;
}

export interface WorkflowSchedulesOptions {
  workflows: WorkflowRegistryInterface;
  manager: JobExecutionManager;
  jobs: JobRegistryInterface;
  /** The scope's authorities context builder, read when a schedule starts a run. */
  authoritiesContextBuilder: () => AuthoritiesContextBuilder | undefined;
  logger: FrontMcpLogger;
  /** The server's name: the leases of its schedules are per server name. */
  serverName: string;
  /** The app whose own endpoint the schedules belong to: another app may have a workflow of the same name. */
  appId?: string;
  /** The server's top-level `redis`: with one, a schedule has one lease for every machine. */
  redis: unknown;
  /** Starts the runs in place of a lease this process holds: at the clock's ticks, with their leases in its store. */
  clocked?: ScheduleClock;
}

/**
 * Read a schedule workflow's cron expression.
 *
 * @throws WorkflowTriggerConfigError when the schedule is missing or can't be read
 */
export async function loadWorkflowSchedule(workflow: WorkflowEntry): Promise<CronSchedule> {
  const { cron, timezone } = resolveWorkflowSchedule(workflow);
  return loadCronSchedule({ expression: cron, timezone }).catch((error: Error) => {
    if (error instanceof MissingPackageError) throw error;
    throw new WorkflowTriggerConfigError(workflow.name, `schedule.cron "${cron}" can't be read: ${error.message}`);
  });
}

/**
 * Check the cron expression of each `trigger: 'schedule'` workflow when the server starts.
 *
 * @throws WorkflowTriggerConfigError for the first one that can't be read
 */
export async function assertWorkflowSchedules(workflows: readonly WorkflowEntry[]): Promise<void> {
  for (const workflow of scheduleWorkflows(workflows)) await loadWorkflowSchedule(workflow);
}

/**
 * Starts a background run of each `trigger: 'schedule'` workflow at its scheduled times, with its `schedule.input`, as
 * the role `schedule:<workflow>`. Each schedule has a lease that one process holds, among the machines that share the
 * server's Redis or, without one, among the processes of this machine that run from the same project root: a scheduled
 * time starts one run, and a process that takes the lease over starts one run for the times that passed meanwhile. A
 * scheduled time stays owed in the lease store until its run exists, and its run has an id of its own, so a process
 * that takes over from a holder that died in between starts that run, unless the job store already holds it. A run
 * that can't start is logged, and not tried again. A lease store that can't be opened is logged once, and opened again
 * until it opens. With a clock, its ticks start the runs, one for each schedule that is due; a run that the store kept
 * from starting is tried again at the next tick.
 */
export class WorkflowSchedules implements OnReady {
  private readonly runners = new Map<WorkflowEntry, { stop(): Promise<void> }>();
  private storage?: Promise<RootStorage>;
  private unsubscribe?: () => void;
  private followed: Promise<void> = Promise.resolve();
  private leaseStoreRetry?: ReturnType<typeof setTimeout>;
  /** The workflows whose last time under the server's key could not be read yet, each said once. */
  private readonly unreadLedgers = new WeakSet<WorkflowEntry>();
  private started = false;
  private stopped = false;

  /** Takes the workflow and job registries, the run manager, and the server name and Redis for leases. */
  constructor(private readonly options: WorkflowSchedulesOptions) {}

  /** Start once the server serves, in a long-lived process only, and follow the workflows registered later. */
  async onReady(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    const { workflows, logger } = this.options;
    const whyNot = this.whyNoneRuns();
    if (whyNot) {
      const names = scheduleWorkflows(workflows.getWorkflows(true)).map((workflow) => `"${workflow.name}"`);
      if (names.length > 0) logger.warn(`Scheduled workflows (${names.join(', ')}) do not run ${whyNot}`);
      return;
    }
    this.unsubscribe = workflows.subscribe({}, () => void this.follow());
    await this.follow();
  }

  private whyNoneRuns(): string | undefined {
    const { clocked } = this.options;
    if (clocked?.noBackgroundRuns) {
      return (
        `here: ${clocked.noBackgroundRuns}. Set deployments[].runs (or runs of createEdgeMcp()), and keep jobs.store in ` +
        'D1 or a Durable Object'
      );
    }
    if (clocked || isLongLivedProcess()) return undefined;
    return (
      'in a serverless or edge deployment: they need a long-lived process, or deployments[].clock and ' +
      'deployments[].runs on a Cloudflare Worker'
    );
  }

  /** Stop every schedule and release its lease. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.leaseStoreRetry);
    this.unsubscribe?.();
    await this.follow();
    await (await this.storage?.catch(() => undefined))?.disconnect();
  }

  /** Bring the running schedules in line with the registry, one change at a time. */
  private follow(): Promise<void> {
    this.followed = this.followed.then(() => this.followRegistry());
    return this.followed;
  }

  /** Stop the runners of schedule workflows no longer registered, and start one for each new one. */
  private async followRegistry(): Promise<void> {
    const registered = this.stopped ? [] : scheduleWorkflows(this.options.workflows.getWorkflows(true));
    const current = new Set(registered);
    for (const [workflow, runner] of this.runners) {
      if (current.has(workflow)) continue;
      this.runners.delete(workflow);
      await runner.stop();
    }
    const { clocked } = this.options;
    const added = registered.filter((workflow) => !this.runners.has(workflow));
    const storage = added.length > 0 && !clocked ? await this.leaseStore(added) : undefined;
    for (const workflow of added) {
      try {
        if (clocked) {
          this.runners.set(workflow, await this.startOnClock(workflow, clocked));
        } else if (storage) {
          const runner = await this.runnerOf(workflow, storage);
          if (!runner) continue;
          this.runners.set(workflow, runner);
          await runner.start();
        }
      } catch (error) {
        this.options.logger.error(
          `The schedule of workflow "${workflow.name}" did not start: ${describeThrown(error)}`,
        );
      }
    }
  }

  /**
   * The lease store, opened once. When it fails to open, the workflows waiting on it are logged once until it opens,
   * and it is opened again a while later unless the schedules stopped.
   */
  private async leaseStore(waiting: readonly WorkflowEntry[]): Promise<RootStorage | undefined> {
    const { redis, logger } = this.options;
    this.storage ??= openLeaseStore(leaseStorageConfig(redis, 'schedule', this.leaseScope()));
    try {
      const storage = await this.storage;
      clearTimeout(this.leaseStoreRetry);
      this.leaseStoreRetry = undefined;
      return storage;
    } catch (error) {
      this.storage = undefined;
      if (!this.leaseStoreRetry) {
        for (const workflow of waiting) {
          logger.error(`The schedule of workflow "${workflow.name}" did not start: ${describeThrown(error)}`);
        }
      }
      this.retryLater();
      return undefined;
    }
  }

  /** Look again a while later for schedules that did not start, unless they stopped. */
  private retryLater(): void {
    if (this.stopped) return;
    clearTimeout(this.leaseStoreRetry);
    this.leaseStoreRetry = setTimeout(() => void this.follow(), LEASE_STORE_RETRY_MS);
    this.leaseStoreRetry.unref?.();
  }

  /** A cluster lease with Redis, a workspace one without. */
  private leaseScope(): LeaseScope {
    return leaseStorageConfig(this.options.redis, 'schedule', 'cluster').type === 'redis' ? 'cluster' : 'workspace';
  }

  /**
   * A cron runner for the workflow's schedule, on a lease in `storage`. Without the time an app's schedule goes on
   * from it would miss a run, so while that can't be read there is none, and it is tried again a while later.
   */
  private async runnerOf(workflow: WorkflowEntry, storage: RootStorage): Promise<DutyRunner | undefined> {
    const { serverName, logger } = this.options;
    const { input } = resolveWorkflowSchedule(workflow);
    const cron = await loadWorkflowSchedule(workflow);
    const serverKey = leaseKey(workflow.name, this.leaseScope(), serverName);
    const key = this.keyOfApp(serverKey);
    let owedByServer: number | undefined;
    try {
      if (key !== serverKey) owedByServer = await this.continueFrom(serverKey, key, storage);
    } catch (error) {
      if (!this.unreadLedgers.has(workflow)) {
        logger.error(`The schedule of workflow "${workflow.name}" did not start: ${describeThrown(error)}`);
      }
      this.unreadLedgers.add(workflow);
      this.retryLater();
      return undefined;
    }
    this.unreadLedgers.delete(workflow);
    return new DutyRunner({
      name: workflow.name,
      label: `The schedule of workflow "${workflow.name}"`,
      key,
      cron,
      owedUntilRun: true,
      leaseMs: SCHEDULE_LEASE_MS,
      storage,
      logger,
      run: (_context, scheduledAt) => {
        // The run of a time owed under the server's key may exist already, under the id that key gave it
        const runKey = scheduledAt === owedByServer ? serverKey : key;
        return this.startRun(workflow, input, scheduledRunId(runKey, scheduledAt));
      },
    });
  }

  /** The lease key of a schedule, with the app's id for an app with an endpoint of its own. */
  private keyOfApp(serverKey: string): string {
    const { appId } = this.options;
    return appId === undefined ? serverKey : `${serverKey}:app:${encodeURIComponent(appId)}`;
  }

  /**
   * An app's schedule goes on from when it was last taken under the server's key, where it was before. Answers the
   * scheduled time whose run was still owed there then. What the first process read there is kept, so every later one,
   * and one that tries again, goes on from the same.
   */
  private async continueFrom(serverKey: string, key: string, storage: RootStorage): Promise<number | undefined> {
    const takenOverKey = `${ranKeyOf(key)}:from-server`;
    // The app's ledger is written last, so what was taken over is there when it is
    const isRecorded = (await storage.get(ranKeyOf(key))) !== null;
    let takenOver = await storage.get(takenOverKey);
    if (takenOver === null) {
      if (isRecorded) return undefined;
      const lastTaken = await storage.get(ranKeyOf(serverKey));
      if (lastTaken === null) return undefined;
      await storage.set(takenOverKey, lastTaken, { ifNotExists: true });
      takenOver = (await storage.get(takenOverKey)) ?? lastTaken;
    }
    await storage.set(ranKeyOf(key), takenOver, { ifNotExists: true });
    return readLedger(takenOver)?.owed;
  }

  /**
   * Have the clock start the workflow's runs. The isolates of a Worker are one place, so a lease has the plain name.
   */
  private async startOnClock(workflow: WorkflowEntry, { clock, scope }: ScheduleClock) {
    const { serverName, logger } = this.options;
    const { input } = resolveWorkflowSchedule(workflow);
    const cron = await loadWorkflowSchedule(workflow);
    const label = `The schedule of workflow "${workflow.name}"`;
    const key = this.keyOfApp(`schedule:${nameKey(workflow.name, serverName)}`);
    const common = { label, key, cron, owedUntilRun: true, leaseMs: SCHEDULE_LEASE_MS, logger };
    const run = async ({ platformEnv, storage }: ClockTick) => {
      let refusal: unknown;
      const startDue = async (_context: unknown, scheduledAt: number) => {
        const failure = await this.startRun(workflow, input, scheduledRunId(key, scheduledAt), { scope, platformEnv });
        // The time stays owed to the next tick, unless that one would be refused as well
        if (failure && !isRefusal(failure.error)) throw failure.error;
        refusal = failure?.error;
      };
      await runDutyIfDue({ ...common, run: startDue }, storage);
      if (refusal) throw refusal;
    };
    const stopTicks = clock.add({ label, run });
    return { stop: async () => stopTicks() };
  }

  /**
   * Start the scheduled run with this id as the schedule's role, unless it exists; a failure is logged and answered. A
   * clock's tick makes the role a request of its own for it, with the bindings of the tick.
   */
  private async startRun(
    workflow: WorkflowEntry,
    input: Record<string, unknown>,
    runId: string,
    tick?: { scope: ScopeEntry; platformEnv: unknown },
  ): Promise<{ error: unknown } | undefined> {
    const { manager, jobs, authoritiesContextBuilder, logger } = this.options;
    const principal = new WorkflowTriggerPrincipal('schedule', workflow.name);
    const authInfo = principal.toAuthInfo();
    const start = () =>
      manager.startWorkflowRunOnce(workflow, jobs, runId, {
        authInfo,
        authoritiesContextBuilder: authoritiesContextBuilder(),
        workflowInput: input,
      });
    try {
      const started = await (tick
        ? ownRequest(tick.scope, { authInfo, platformEnv: tick.platformEnv }).run(start)
        : start());
      if (!started) logger.verbose(`The schedule of workflow "${workflow.name}" already started run ${runId}`);
      return undefined;
    } catch (error) {
      logger.warn(`The schedule did not start workflow "${workflow.name}": ${whyNotStarted(error, principal.role)}`);
      return { error };
    }
  }
}

/** The id of a schedule's run for a scheduled time, the same in every process that shares the schedule's lease. */
export function scheduledRunId(leaseKey: string, scheduledAt: number): string {
  return `schedule-${scheduledAt}-${sha256Hex(leaseKey).slice(0, 16)}`;
}

/** Whether the workflow's rules or its input schema refuse the run, as they will the next time. */
const isRefusal = (error: unknown) => error instanceof JobNotAuthorizedError || error instanceof InvalidInputError;

/** Why a scheduled run did not start, with a fix when the job's rules don't allow the schedule's role. */
function whyNotStarted(error: unknown, role: string): string {
  if (error instanceof JobNotAuthorizedError) {
    return `its create or execute rules don't allow the role "${role}"; add it to their roles`;
  }
  return error instanceof InvalidInputError ? error.getInternalMessage() : describeThrown(error);
}
