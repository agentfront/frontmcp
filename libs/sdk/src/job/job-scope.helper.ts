import { type Token } from '@frontmcp/di';
import { isEdgeRuntime, type SqliteAdapterOptions } from '@frontmcp/utils';

import { layoutScopeOf } from '../auth/user-store-issuer';
import { RUN_LIMIT_MS, type BackgroundRunHost } from '../background-run/background-run.types';
import { ChannelEventBus } from '../channel/sources/app-event.source';
import {
  completionEventsOf,
  completionOutputText,
  type ScopeCompletionEvents,
} from '../channel/sources/completion-events';
import { type JobCompletionEvent } from '../channel/sources/job-completion.source';
import { doAtEveryTick, serverClockOf } from '../clock/server-clock.flag';
import { type EntryOwnerRef, type RedisOptionsInput, type ScopeEntry } from '../common';
import { type JobEntry } from '../common/entries/job.entry';
import { type WorkflowEntry } from '../common/entries/workflow.entry';
import { type JobType } from '../common/interfaces/job.interface';
import { type FrontMcpLogger } from '../common/interfaces/logger.interface';
import { type WorkflowType } from '../common/interfaces/workflow.interface';
import { type JobRunner } from '../common/metadata/job.metadata';
import { type CloudflareStoreOptions } from '../common/metadata/shared-store.metadata';
import { type WorkflowStep } from '../common/metadata/workflow.metadata';
import type FlowRegistry from '../flows/flow.registry';
import { FrontMcpConfig } from '../front-mcp/front-mcp.tokens';
import type ProviderRegistry from '../provider/provider.registry';
import { isCloudflareStorage } from '../storage/cloudflare-storage';
import { validateWorkflowDag } from '../workflow/engine/workflow.engine';
import ExecuteWorkflowTool from '../workflow/tools/execute-workflow.tool';
import GetWorkflowStatusTool from '../workflow/tools/get-workflow-status.tool';
import ListWorkflowsTool from '../workflow/tools/list-workflows.tool';
import RegisterWorkflowTool from '../workflow/tools/register-workflow.tool';
import RemoveWorkflowTool from '../workflow/tools/remove-workflow.tool';
import UpdateWorkflowTool from '../workflow/tools/update-workflow.tool';
import { listenToWorkflowEvents } from '../workflow/trigger/workflow-events';
import { assertWorkflowSchedules, WorkflowSchedules, type ScheduleClock } from '../workflow/trigger/workflow-schedules';
import { assertWorkflowTriggers, eventWorkflows } from '../workflow/trigger/workflow-triggers';
import WorkflowRegistry, { type WorkflowRegistryInterface } from '../workflow/workflow.registry';
import { normalizeWorkflow } from '../workflow/workflow.utils';
import { DEFAULT_BACKGROUND_RUNS_PER_CALLER } from './background-run-limit';
import {
  DETACHED_FLUSH_MS,
  detachedRunLimitsOf,
  JobExecutionManager,
  type JobExecutionManagerOptions,
} from './execution/job-execution.manager';
import ExecuteJobFlow from './flows/execute-job.flow';
import { createJobAdmission, type JobAdmissionOptions } from './job-admission';
import JobRegistry, { type JobRegistryInterface } from './job.registry';
import { normalizeJob } from './job.utils';
import { JobRunResource } from './resources/job-run.resource';
import { assertRunnersAvailable, assertWorkflowRunnersAvailable } from './runner/job-runner';
import { RUNNER_HEARTBEAT_TTL_SECONDS } from './runner/run-flusher';
import { createJobDefinitionStore } from './store/job-definition-store.factory';
import { type JobDefinitionStore } from './store/job-definition.interface';
import { createJobStateStore, type JobStateStoreResult } from './store/job-state-store.factory';
import { type JobRunRecord, type JobStateStore, type WorkflowRunRecord } from './store/job-state.interface';
import CancelJobTool from './tools/cancel-job.tool';
import ExecuteJobTool from './tools/execute-job.tool';
import GetJobStatusTool from './tools/get-job-status.tool';
// Import tools
import ListJobsTool from './tools/list-jobs.tool';
import RegisterJobTool from './tools/register-job.tool';

export interface JobsConfig {
  enabled: boolean;
  /**
   * Let callers register workflows of the server's jobs at runtime (`register_workflow`, `update_workflow`). A job
   * can't be registered at runtime: `register_job`, which took a script, answers with an error that says so.
   *
   * Off by default (GHSA-58v2-gpcc-jmqv). Turn it on only when an agent is genuinely meant to author workflows, and
   * pair it with `permissions` on the surrounding surface.
   *
   * @default false
   */
  allowDynamicRegistration?: boolean;
  /**
   * Where runs are kept; unset, the top-level `redis` or `sqlite` (see {@link resolveJobsStore}).
   * `false` keeps them in memory although the server has either.
   */
  store?: JobsStoreConfig | false;
  /** How long an attempt of a job that sets no `timeout` may run, in ms; 0 for no limit. @default 300000 */
  defaultTimeoutMs?: number;
  /** How long a run of a workflow that sets no `timeout` may run, in ms; 0 for no limit. @default 600000 */
  defaultWorkflowTimeoutMs?: number;
  /** When job attempts may start: at most `concurrency` at once, each claiming `memoryMb`, waiting up to `maxWaitMs`. */
  admission?: JobAdmissionOptions;
  /** Where the attempts of a job that sets no `runner` run. @default 'inline' */
  runner?: JobRunner;
  /** The processes of detached runs (see {@link JobsDetachedConfig}). */
  detached?: JobsDetachedConfig;
  /** The background runs that are not detached: how many unfinished ones a caller may have. */
  background?: { maxRunsPerCaller?: number };
}

/** `jobs.detached`: what the process of a detached job or workflow run boots. */
export interface JobsDetachedConfig {
  /**
   * `'server'` boots the server's whole config. `'app'` boots only the apps the run needs: the app that declares its
   * job, or the workflow's and its steps' jobs', with the server-level providers and plugins; the whole config when one
   * of them is on no app declared as a class (an app loaded from a package).
   * @default 'server'
   */
  boot?: 'server' | 'app';
  /**
   * How many detached runs this server holds at once, until each ends: a call past it is refused with
   * `JOB_RUNNER_BUSY` and starts no process. With `jobs.admission.scope: 'machine'`, at most its `concurrency`.
   * @default twice the CPUs, at least 4
   */
  maxRuns?: number;
  /** How many of them one caller (its subject, or its session without one) holds at once. @default 4 */
  maxRunsPerCaller?: number;
}

/**
 * `jobs.store`: Redis, a SQLite file the processes on one machine share, or the D1 database or Durable Object of a
 * Cloudflare Worker; memory when none is set.
 */
export interface JobsStoreConfig extends CloudflareStoreOptions {
  redis?: RedisOptionsInput;
  sqlite?: SqliteAdapterOptions;
  keyPrefix?: string;
}

/** How often an active run reads a shared store for a cancel another process wrote. */
const CANCEL_POLL_MS = 1_000;

/**
 * The store jobs use: memory (undefined) with `jobs.store: false`; `jobs.store` when it names a backend, else the
 * server's top-level `redis` (unless it is Upstash, which the job stores cannot open over REST) with keys under its `keyPrefix` +
 * `jobs:`, else its top-level `sqlite`, else memory.
 */
export function resolveJobsStore(
  store: JobsStoreConfig | false | undefined,
  topLevel: { redis?: RedisOptionsInput; sqlite?: SqliteAdapterOptions },
): JobsStoreConfig | undefined {
  if (store === false) return undefined;
  if (store?.type || store?.redis || store?.sqlite) return store;
  const redis = topLevel.redis;
  if (redis && !isUpstash(redis)) {
    const keyPrefix = store?.keyPrefix ?? (redis.keyPrefix === undefined ? undefined : `${redis.keyPrefix}jobs:`);
    return { ...store, redis, ...(keyPrefix === undefined ? {} : { keyPrefix }) };
  }
  if (topLevel.sqlite) return { ...store, sqlite: topLevel.sqlite };
  return store;
}

/** The option whose store the jobs would open, as {@link resolveJobsStore} picks it: a browser opens none of them. */
export function jobsServerStore(
  store: JobsStoreConfig | false | undefined,
  topLevel: { redis?: RedisOptionsInput; sqlite?: unknown },
): string | undefined {
  if (store === false) return undefined;
  if (store && isCloudflareStorage(store.type)) {
    return `jobs.store: { type: '${store.type}' }`;
  }
  if (store?.sqlite) return 'jobs.store.sqlite';
  // The job stores open `jobs.store.redis` with the Redis client whatever its provider
  if (store?.redis) return 'jobs.store.redis';
  if (topLevel.redis && !isUpstash(topLevel.redis)) return 'redis';
  return topLevel.sqlite ? 'sqlite' : undefined;
}

/** The job stores speak the Redis protocol, which Upstash's REST API does not serve, so jobs pass over a top-level one. */
function isUpstash(redis: RedisOptionsInput): boolean {
  return 'provider' in redis && redis.provider === 'upstash';
}

export interface RegisterJobCapabilitiesArgs {
  providers: ProviderRegistry;
  /** The scope's flow registry, where the `jobs:execute-job` flow every job attempt runs through is registered. */
  flowRegistry: FlowRegistry;
  owner: EntryOwnerRef;
  jobsList: JobType[];
  /** The provider registry of each job declared on an app, by its token (see `appEntryProviders`). */
  jobProviders?: ReadonlyMap<Token, ProviderRegistry>;
  workflowsList: WorkflowType[];
  jobsConfig: JobsConfig;
  logger: FrontMcpLogger;
  notifyFn?: (data: Record<string, unknown>) => Promise<void>;
  /** The server was started by an entry a detached runner runs again (`bootstrap()`, `runStdio()`, `runUnixSocket()`). */
  entryServer?: boolean;
  /** The scope was booted by a detached runner, which runs one run and reconciles nothing. */
  jobWorker?: boolean;
  /** Where the server hands its background runs over. */
  backgroundRunHost?: BackgroundRunHost;
}

export interface JobCapabilitiesResult {
  jobRegistry: JobRegistryInterface;
  workflowRegistry: WorkflowRegistryInterface;
  executionManager: JobExecutionManager;
  stateStore: JobStateStore;
  definitionStore: JobDefinitionStore;
  managementTools: any[];
  /** What starts the `trigger: 'event'` workflows' runs; undefined in a detached runner. */
  workflowEvents?: WorkflowEventListening;
}

/** The `trigger: 'event'` workflows listening on the scope's event bus, those registered later included. */
export interface WorkflowEventListening {
  /** The bus they listen on; undefined until a workflow has `trigger: 'event'`. */
  readonly bus: ChannelEventBus | undefined;
  stop(): void;
}

/**
 * Helper function for registering job/workflow capabilities in scope.
 * Follows the skill-scope.helper.ts pattern.
 */
export async function registerJobCapabilities(args: RegisterJobCapabilitiesArgs): Promise<JobCapabilitiesResult> {
  const { providers, flowRegistry, owner, jobsList, jobProviders, workflowsList, jobsConfig, logger, notifyFn } = args;
  const { entryServer = false, jobWorker = false, backgroundRunHost } = args;

  // Every attempt of every job runs through this hookable flow (#700)
  await flowRegistry.registryFlows([ExecuteJobFlow]);

  // 1. Create stores
  const { keyPrefix = 'mcp:jobs:', ...backend } = jobsConfig.store || {};

  const { store: stateStore, type: stateStoreType } = await createJobStateStore({ ...backend, keyPrefix }, logger);
  logger.info(`Job state store: ${stateStoreType}`);

  const { store: definitionStore, type: defStoreType } = await createJobDefinitionStore(
    { ...backend, keyPrefix: keyPrefix + 'def:' },
    logger,
  );
  logger.info(`Job definition store: ${defStoreType}`);

  // 2. Load dynamic definitions
  const dynamicWorkflows = await definitionStore.listWorkflowDefinitions();

  // 3. Initialize registries
  const jobRegistry = new JobRegistry(providers, jobsList, owner, jobProviders);
  await jobRegistry.ready;

  const workflowRegistry = new WorkflowRegistry(providers, workflowsList, owner);
  await workflowRegistry.ready;

  // Register dynamic workflows
  for (const dynWf of dynamicWorkflows) {
    workflowRegistry.registerDynamic(dynWf);
  }

  // Refused at boot: a detached job this server can't outlive, a webhook workflow without a usable secret or path, or
  // a schedule workflow whose cron can't be read
  try {
    assertRunnersAvailable(jobRegistry.getJobs(), jobsConfig.runner);
    assertWorkflowRunnersAvailable(workflowRegistry.getWorkflows(true), (name) => jobRegistry.findByName(name));
    assertWorkflowTriggers(workflowRegistry.getWorkflows(true));
    await assertWorkflowSchedules(workflowRegistry.getWorkflows(true));
  } catch (error) {
    await stateStore.dispose();
    await definitionStore.dispose();
    throw error;
  }
  warnInvalidWorkflowDags(workflowRegistry.getWorkflows(true), logger);

  // Machine-wide admission keeps its leases in the job store, which a memory store shares with no other process
  let admission: ReturnType<typeof createJobAdmission>;
  try {
    admission = createJobAdmission(jobsConfig.admission, stateStore, (message) => logger.warn(message), stateStoreType);
  } catch (error) {
    await stateStore.dispose();
    await definitionStore.dispose();
    throw error;
  }
  if (jobsConfig.admission?.scope === 'machine' && stateStoreType === 'memory') {
    logger.warn(
      "jobs.admission.scope 'machine' keeps its leases in the job store, which is in memory here: it bounds this " +
        "process's attempts only. Set jobs.store.sqlite, a top-level sqlite, or redis to bound the machine's.",
    );
  }

  // 4. Create execution manager. Its status notifications also publish finished job and workflow
  // runs to the scope's completions, which `job-completion` channel sources subscribe to.
  const scope = providers.getActiveScope();
  const completions = completionEventsOf(scope);
  const background = await backgroundRunsOf(scope, stateStoreType, backgroundRunHost);
  if (background.handOver) {
    warnOfLongTimeouts([...jobRegistry.getJobs(), ...workflowRegistry.getWorkflows(true)], logger);
  }
  const executionManager = new JobExecutionManager(
    stateStore,
    logger,
    async (data) => {
      // Read before the notification is awaited: a store that lets go of finished runs may drop it meanwhile
      const finished = await finishedRunOf(data, stateStore, logger);
      await notifyFn?.(data);
      if (finished) publishJobCompletion(finished, completions);
    },
    scope,
    {
      defaultTimeoutMs: jobsConfig.defaultTimeoutMs,
      defaultWorkflowTimeoutMs: jobsConfig.defaultWorkflowTimeoutMs,
      admission,
      // A store other processes share can carry a cancel this process must notice
      cancelPollMs: stateStoreType === 'memory' ? undefined : jobWorker ? DETACHED_FLUSH_MS : CANCEL_POLL_MS,
      runner: jobsConfig.runner,
      findJob: (name) => jobRegistry.findByName(name),
      workflows: { find: (name) => workflowRegistry.findByName(name), jobs: jobRegistry },
      detachedUnavailable: detachedUnavailable(stateStoreType, !entryServer && !jobWorker),
      detachedLimits: detachedRunLimitsOf(jobsConfig.detached, jobsConfig.admission),
      inWorkerIsolates: isCloudflareStorage(stateStoreType),
      ...background,
      backgroundLimit:
        jobsConfig.background?.maxRunsPerCaller ?? (background.handOver && DEFAULT_BACKGROUND_RUNS_PER_CALLER),
    },
  );
  doAtEveryTick(scope, 'The end of stopped job runs', () => executionManager.endAbandonedRuns());
  // At shutdown the runs left are interrupted (their cleanup runs) before the stores close
  scope.onDispose(async () => {
    await executionManager.dispose(providers.shutdownHookTimeoutMs);
    await stateStore.dispose();
    await definitionStore.dispose();
  });
  scope.resources.registerDynamicResource(JobRunResource);
  // `trigger: 'event'` workflows listen on the scope's event bus, which app-event channel sources share
  const workflowEvents = jobWorker
    ? undefined
    : listenToEvents(scope, workflowRegistry, executionManager, jobRegistry, logger);
  if (workflowEvents) scope.onDispose(() => workflowEvents.stop());
  if (!jobWorker) {
    const clock = serverClockOf(scope.metadata);
    const clocked = clock && { clock, scope, noBackgroundRuns: background.backgroundUnavailable?.why };
    await startSchedulesWhenServing(scope, providers, workflowRegistry, executionManager, jobRegistry, clocked);
  }
  // Runs a dead runner left are settled in the background; on a Worker whoever reads or starts a run does it
  if ((stateStoreType === 'redis' || stateStoreType === 'sqlite') && !jobWorker) {
    const reconcile = () =>
      void executionManager
        .reconcile()
        .catch((error: unknown) => logger.warn(`Could not reconcile the job runs in the store: ${String(error)}`));
    reconcile();
    // The heartbeat of a runner that stopped just before this start has expired by then
    const reconcileAgain = setTimeout(reconcile, RUNNER_HEARTBEAT_TTL_SECONDS * 1_000);
    reconcileAgain.unref?.();
    scope.onDispose(() => clearTimeout(reconcileAgain));
  }

  // 5. Collect management tools. The dynamic-registration pair is omitted
  // unless the operator opted in — an unregistered tool cannot be called at
  // all, which is a stronger guarantee than a check inside it (the tools carry
  // that check too, as defense in depth).
  const managementTools: any[] = [
    ListJobsTool,
    ExecuteJobTool,
    GetJobStatusTool,
    CancelJobTool,
    ListWorkflowsTool,
    ExecuteWorkflowTool,
    GetWorkflowStatusTool,
    RemoveWorkflowTool,
  ];

  if (jobsConfig.allowDynamicRegistration === true) {
    managementTools.push(RegisterJobTool, RegisterWorkflowTool, UpdateWorkflowTool);
    logger.warn(
      "Registering workflows at runtime is ENABLED: register_workflow adds a workflow of the server's jobs, and " +
        'update_workflow changes one. A job is declared in code: register_job refuses a script.',
    );
  }

  logger.info(
    `Jobs initialized: ${jobRegistry.getJobs().length} jobs, ${workflowRegistry.getWorkflows().length} workflows`,
  );

  return {
    jobRegistry,
    workflowRegistry,
    executionManager,
    stateStore,
    definitionStore,
    managementTools,
    workflowEvents,
  };
}

/**
 * Register jobs and workflows an app serves after the job system started (an ESM app's new version). A job whose
 * runner the server can't start is refused, as startup refuses it. Resolves to a function that unregisters them.
 */
export async function registerAppJobEntries(args: {
  jobRegistry: JobRegistryInterface;
  workflowRegistry: WorkflowRegistryInterface;
  jobs: readonly JobType[];
  workflows: readonly WorkflowType[];
  providers: ProviderRegistry;
  runner?: JobRunner;
}): Promise<() => void> {
  const { jobRegistry, workflowRegistry } = args;
  assertRunnersAvailable(
    args.jobs.map((job) => {
      const { metadata } = normalizeJob(job);
      return { name: metadata.name, metadata };
    }),
    args.runner,
  );
  const jobTokens = await jobRegistry.registerAppJobs(args.jobs, args.providers);
  try {
    assertWorkflowRunnersAvailable(
      args.workflows.map((workflow) => {
        const { metadata } = normalizeWorkflow(workflow);
        return { name: metadata.name, metadata };
      }),
      (name) => jobRegistry.findByName(name),
    );
    const workflowTokens = workflowRegistry.registerAppWorkflows(args.workflows);
    return () => {
      jobRegistry.unregisterJobs(jobTokens);
      workflowRegistry.unregisterWorkflows(workflowTokens);
    };
  } catch (error) {
    jobRegistry.unregisterJobs(jobTokens);
    throw error;
  }
}

/** A function that unregisters the jobs and workflows an app loaded itself, which startup registered with the declared ones. */
export function unregistersAppJobEntries(
  jobRegistry: JobRegistryInterface,
  workflowRegistry: WorkflowRegistryInterface,
  entries: { jobs: readonly JobType[]; workflows: readonly WorkflowType[] },
): () => void {
  const jobTokens = entries.jobs.map((job) => normalizeJob(job).provide as Token);
  const workflowTokens = entries.workflows.map((workflow) => normalizeWorkflow(workflow).provide as Token);
  return () => {
    jobRegistry.unregisterJobs(jobTokens);
    workflowRegistry.unregisterWorkflows(workflowTokens);
  };
}

/**
 * Start the runs of the `trigger: 'schedule'` workflows once the server serves (its providers' `onReady()` phase), or
 * at once when the job system starts after that, and stop them when the scope is disposed, before the runs' stores.
 */
async function startSchedulesWhenServing(
  scope: ScopeEntry,
  providers: ProviderRegistry,
  workflows: WorkflowRegistryInterface,
  manager: JobExecutionManager,
  jobs: JobRegistryInterface,
  clocked: ScheduleClock | undefined,
): Promise<void> {
  const config = providers.get(FrontMcpConfig);
  const schedules = new WorkflowSchedules({
    workflows,
    manager,
    jobs,
    authoritiesContextBuilder: () => scope.authoritiesContextBuilder,
    logger: scope.logger,
    serverName: config.info?.name ?? 'frontmcp',
    appId: layoutScopeOf(scope),
    redis: config.redis,
    clocked,
  });
  scope.onDispose(() => schedules.stop());
  await providers.addDynamicProviders([
    { name: 'frontmcp:workflow-schedules', provide: WorkflowSchedules, useValue: schedules },
  ]);
  if (providers.readyHooksStarted) await schedules.onReady();
}

/**
 * Start the runs of the `trigger: 'event'` workflows on the scope's event bus, and keep doing so as workflows are
 * registered and unregistered later (an ESM app's new version). The bus is the scope's when it has one, else one made
 * for the first such workflow.
 */
function listenToEvents(
  scope: ScopeEntry,
  workflows: WorkflowRegistryInterface,
  manager: JobExecutionManager,
  jobs: JobRegistryInterface,
  logger: FrontMcpLogger,
): WorkflowEventListening {
  let bus: ChannelEventBus | undefined;
  const listening = new Map<WorkflowEntry, () => void>();
  const listeners = { scope, manager, jobs, authoritiesContextBuilder: () => scope.authoritiesContextBuilder, logger };
  const followRegistry = () => {
    const current = new Set(eventWorkflows(workflows.getWorkflows(true)));
    for (const [workflow, stopListening] of listening) {
      if (current.has(workflow)) continue;
      stopListening();
      listening.delete(workflow);
    }
    for (const workflow of current) {
      if (listening.has(workflow)) continue;
      bus ??= scope.channelEventBus ?? new ChannelEventBus(logger);
      listening.set(workflow, listenToWorkflowEvents([workflow], { ...listeners, bus }));
    }
  };
  followRegistry();
  const unsubscribe = workflows.subscribe({}, followRegistry);
  return {
    get bus() {
      return bus;
    },
    stop: () => {
      unsubscribe();
      for (const stopListening of listening.values()) stopListening();
      listening.clear();
    },
  };
}

/** Where a server that runs nothing after the answer of a call sends its background runs, or why it has no such place. */
async function backgroundRunsOf(
  scope: ScopeEntry,
  storeType: JobStateStoreResult['type'],
  host: BackgroundRunHost | undefined,
): Promise<Pick<JobExecutionManagerOptions, 'handOver' | 'backgroundUnavailable'>> {
  if (host && isCloudflareStorage(storeType)) {
    const { JobRunHandOver } = await import('./runner/job-run-hand-over.js');
    return { handOver: new JobRunHandOver(host, scope) };
  }
  if (host) {
    return {
      backgroundUnavailable: {
        why: 'job runs are kept in the memory of one isolate, which the Durable Object of a background run cannot read',
        remedy: "Set jobs.store to { type: 'cloudflare-d1' } or { type: 'cloudflare-durable-object' }",
      },
    };
  }
  if (!isEdgeRuntime()) return {};
  return {
    backgroundUnavailable: {
      why: 'nothing runs on this edge runtime after the answer of its call',
      remedy:
        'Run it with background: false; or, on a Cloudflare Worker, add `runs: {}` to the cloudflare entry of ' +
        '`deployments` (or to createEdgeMcp()) and set jobs.store',
    },
  };
}

/** Warns of jobs and workflows whose own `timeout` is over the time a background run has. */
function warnOfLongTimeouts(entries: ReadonlyArray<JobEntry | WorkflowEntry>, logger: FrontMcpLogger): void {
  for (const { name, metadata } of entries) {
    if (!metadata.timeout || metadata.timeout <= RUN_LIMIT_MS) continue;
    logger.warn(
      `The timeout of "${name}" is ${metadata.timeout} ms, and a background run may take ${RUN_LIMIT_MS} ms here, ` +
        'its retries included: it is interrupted then',
    );
  }
}

/** Why a server cannot start detached runs, and what to do instead; undefined when it can. */
function detachedUnavailable(
  storeType: JobStateStoreResult['type'],
  inProcess: boolean,
): { why: string; remedy: string } | undefined {
  if (inProcess) {
    return {
      why: 'this server was not started by an entry a detached process can run again (bootstrap(), runStdio(), runUnixSocket() or @FrontMcp), as an in-process server (create(), createDirect(), connect(), the generated CLI) is not',
      remedy: "Start the server from its entry (node dist/main.js, frontmcp dev), or set runner: 'inline' on the job",
    };
  }
  if (storeType === 'memory') {
    return {
      why: 'job runs are kept in this process memory, which a detached process cannot read',
      remedy:
        'Give jobs a store other processes share: jobs.store.sqlite, or a top-level sqlite or redis without jobs.store: false',
    };
  }
  return undefined;
}

/** A finished run's status notification, with its run record. */
interface FinishedRun {
  type: 'job:status' | 'workflow:status';
  status: JobCompletionEvent['status'];
  run: JobRunRecord | WorkflowRunRecord;
}

/** The run record of a status notification of a run that ended; one the store no longer has is logged. */
async function finishedRunOf(
  data: Record<string, unknown>,
  stateStore: JobStateStore,
  logger: FrontMcpLogger,
): Promise<FinishedRun | undefined> {
  const { type, state, runId } = data;
  if (type !== 'job:status' && type !== 'workflow:status') return undefined;
  const status = completionStatusOf(state);
  if (!status || typeof runId !== 'string') return undefined;
  const run = await stateStore.getRun(runId);
  if (!run) logger.warn(`Run ${runId} ended, but the job store no longer has it: its completion is not published`);
  return run ? { type, status, run } : undefined;
}

/**
 * Publish a finished job or workflow run (the status notification of a run that ended) as a job
 * completion, from its run record. The event names the session that ran it, if any.
 */
function publishJobCompletion({ type, status, run }: FinishedRun, completions: ScopeCompletionEvents): void {
  const workflowName = type === 'workflow:status' ? (run as Partial<WorkflowRunRecord>).workflowName : undefined;
  completions.jobs.emit({
    jobName: workflowName ?? run.jobName,
    jobId: run.jobId,
    status,
    ...(run.completedAt !== undefined ? { durationMs: run.completedAt - run.startedAt } : {}),
    ...(status === 'success' ? { output: completionOutputText(run.result) } : { error: run.error?.message }),
    attempt: run.attempt,
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
  });
}

/** How a run that ended in `state` reads as a job completion; undefined while it has not ended. */
function completionStatusOf(state: unknown): JobCompletionEvent['status'] | undefined {
  switch (state) {
    case 'completed':
      return 'success';
    case 'failed':
    case 'interrupted':
      return 'error';
    case 'timed_out':
      return 'timeout';
    case 'cancelled':
      return 'cancelled';
    default:
      return undefined;
  }
}

/**
 * Warn at startup about each workflow whose steps every run of it fails on (a duplicate step id, a `dependsOn` that
 * names no step of it, or a cycle), which used to show only when a run started. The server still starts.
 */
function warnInvalidWorkflowDags(
  workflows: readonly { name: string; metadata: { steps: WorkflowStep[] } }[],
  logger: FrontMcpLogger,
): void {
  for (const workflow of workflows) {
    try {
      validateWorkflowDag(workflow.metadata.steps);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(`Workflow "${workflow.name}" fails every run: ${reason}`);
    }
  }
}
