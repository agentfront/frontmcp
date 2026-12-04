import { getAsyncContextMode } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { type WorkflowExecutionResult } from '../../common/interfaces/workflow.interface';
import { MAX_JOB_TIMER_MS } from '../../common/metadata/job.metadata';
import {
  type WorkflowMetadata,
  type WorkflowStep,
  type WorkflowStepContext,
  type WorkflowStepResult,
} from '../../common/metadata/workflow.metadata';
import {
  WorkflowDagValidationError,
  WorkflowStepNotFoundError,
  WorkflowTimeoutError,
} from '../../errors/workflow.errors';
import { toJobError } from '../../job/job-attempt';
import { type JobRegistryInterface } from '../../job/job.registry';
import { WorkflowStepExecutor, type WorkflowStepExecutorExtra } from './workflow-step.executor';

/** A step's result as the run record keeps it: with its job, and when it started and ended. */
export interface WorkflowStepRunResult extends WorkflowStepResult {
  jobName: string;
  startedAt: number;
  completedAt: number;
}

export interface WorkflowEngineExtra extends WorkflowStepExecutorExtra {
  /** Told as each step ends (completed, failed or skipped), so the run record shows the steps while the run goes on. */
  onStepResult?: (stepId: string, result: WorkflowStepRunResult) => void;
  /** The timeout of a workflow that sets none (`jobs.defaultWorkflowTimeoutMs`); unset, 600000 ms. `0` sets no limit. */
  defaultWorkflowTimeoutMs?: number;
}

/** A workflow's timeout when neither the workflow nor `jobs.defaultWorkflowTimeoutMs` sets one: 10 minutes. */
export const DEFAULT_WORKFLOW_TIMEOUT_MS = 600_000;

/** The workflows whose runs have warned that a ready step waited for its batch, once per process each. */
const warnedBatchWaits = new Set<string>();

/**
 * DAG-based workflow execution engine.
 *
 * Algorithm:
 * 1. Validate DAG (topological sort, detect cycles)
 * 2. Build step dependency graph
 * 3. Loop:
 *    a. Find ready steps (all dependsOn completed, or skipped by their condition); a step that
 *       depends on a failed step, directly or not, is skipped
 *    b. Evaluate conditions
 *    c. Compute inputs
 *    d. Execute ready steps in parallel (bounded by maxConcurrency): by default as a batch, whose steps all end
 *       before more start; with `startStepsWhenReady`, a step starts as soon as its dependencies are done
 *    e. Record results
 * 4. Return WorkflowExecutionResult
 */
export class WorkflowEngine {
  private readonly metadata: WorkflowMetadata;
  private readonly jobRegistry: JobRegistryInterface;
  private readonly executorExtra: WorkflowStepExecutorExtra;
  private readonly logger: FrontMcpLogger;
  private readonly maxConcurrency: number;
  /** The run's signal: once it aborts, no step starts, the running steps' attempts are aborted, and the run ends with its reason. */
  private readonly signal?: AbortSignal;
  private readonly onStepResult?: WorkflowEngineExtra['onStepResult'];
  private readonly defaultWorkflowTimeoutMs?: number;

  constructor(
    metadata: WorkflowMetadata,
    jobRegistry: JobRegistryInterface,
    logger: FrontMcpLogger,
    { onStepResult, defaultWorkflowTimeoutMs, ...extra }: WorkflowEngineExtra,
  ) {
    this.metadata = metadata;
    this.logger = logger;
    this.maxConcurrency = metadata.maxConcurrency ?? 5;
    this.signal = extra.signal;
    this.onStepResult = onStepResult;
    this.defaultWorkflowTimeoutMs = defaultWorkflowTimeoutMs;
    this.jobRegistry = jobRegistry;
    this.executorExtra = { ...extra, workflowName: extra.workflowName ?? metadata.name };
  }

  /**
   * Run the workflow's steps.
   *
   * @param workflowInput - The run's input, as the workflow's `inputSchema` parsed it: a step without `input` gets it,
   *   and each step's `input` and `condition` functions receive it
   */
  async execute(workflowInput: Record<string, unknown> = {}): Promise<WorkflowExecutionResult> {
    const startedAt = Date.now();
    const steps = this.metadata.steps;

    // Validate DAG
    validateWorkflowDag(steps);

    // Step results store
    const stepResults = new Map<string, WorkflowStepResult>();
    const record = (step: WorkflowStep, result: WorkflowStepResult, stepStartedAt = Date.now()) => {
      stepResults.set(step.id, result);
      try {
        this.onStepResult?.(step.id, {
          ...result,
          jobName: step.jobName,
          startedAt: stepStartedAt,
          completedAt: Date.now(),
        });
      } catch (error) {
        this.logger.warn(`Could not report the result of step "${step.id}": ${toJobError(error).message}`);
      }
    };

    // Build step context accessor
    const stepsContext: WorkflowStepContext = {
      get(alias: string): WorkflowStepResult {
        const result = stepResults.get(alias);
        if (!result) {
          throw new WorkflowStepNotFoundError(alias);
        }
        return result;
      },
    };

    // Track pending and completed steps
    const completed = new Set<string>();
    const failed = new Set<string>();
    const skipped = new Set<string>();
    // Skipped because a step they depend on failed: their dependents are skipped too
    const blocked = new Set<string>();
    const allStepIds = new Set(steps.map((s) => s.id));

    // Timeout handling: the run stops where it is when its `timeout` passes, as a cancel stops it. No step starts
    // after it, and the running steps' attempts are aborted with `WorkflowTimeoutError`, which those steps fail
    // with; the steps that ended keep their results. `0` sets no limit. A timeout longer than a timer can hold is
    // checked between steps only.
    const timeoutMs = this.metadata.timeout ?? this.defaultWorkflowTimeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
    const deadline = timeoutMs > 0 ? startedAt + timeoutMs : Number.POSITIVE_INFINITY;
    const stop = new AbortController();
    const followRun = () => stop.abort(this.signal?.reason);
    if (this.signal?.aborted) followRun();
    else this.signal?.addEventListener('abort', followRun, { once: true });
    const timer =
      timeoutMs > 0 && timeoutMs <= MAX_JOB_TIMER_MS
        ? setTimeout(() => stop.abort(new WorkflowTimeoutError(this.metadata.name, timeoutMs)), timeoutMs)
        : undefined;
    const stepExecutor = new WorkflowStepExecutor(this.jobRegistry, this.logger, {
      ...this.executorExtra,
      signal: stop.signal,
    });

    const startWhenReady = this.metadata.startStepsWhenReady === true;
    const limit = getAsyncContextMode() === 'serialized' ? 1 : this.maxConcurrency;
    // The steps running now, each settling once it ended and was recorded
    const running = new Map<string, Promise<void>>();
    const readySteps = () =>
      steps.filter((step) => {
        if (completed.has(step.id) || failed.has(step.id) || skipped.has(step.id) || running.has(step.id)) {
          return false;
        }
        const deps = step.dependsOn ?? [];
        return deps.every((d) => completed.has(d) || (skipped.has(d) && !blocked.has(d)));
      });
    const runStep = async (step: WorkflowStep): Promise<void> => {
      // Evaluate condition
      if (step.condition) {
        try {
          const shouldRun = step.condition(stepsContext, workflowInput);
          if (!shouldRun) {
            skipped.add(step.id);
            record(step, { outputs: {}, state: 'skipped' });
            this.logger.info(`Skipping step "${step.id}" (condition returned false)`);
            return;
          }
        } catch (err) {
          this.logger.warn(`Step "${step.id}" condition evaluation failed: ${err}`);
          skipped.add(step.id);
          record(step, { outputs: {}, state: 'skipped' });
          return;
        }
      }

      // Execute step
      const stepStartedAt = Date.now();
      try {
        // Compute input
        const input =
          typeof step.input === 'function' ? step.input(stepsContext, workflowInput) : (step.input ?? workflowInput);

        const result = await stepExecutor.executeStep(step, input);
        completed.add(step.id);
        record(step, result, stepStartedAt);
        this.logger.info(`Step "${step.id}" completed successfully`);
      } catch (err) {
        // The step's result says why it failed, as a failed job run's `error` does
        const { name, message } = toJobError(err);
        record(step, { outputs: {}, state: 'failed', error: { name, message } }, stepStartedAt);
        if (step.continueOnError) {
          completed.add(step.id);
          this.logger.warn(`Step "${step.id}" failed but continueOnError=true: ${err}`);
        } else {
          failed.add(step.id);
          this.logger.error(`Step "${step.id}" failed: ${err}`);
        }
      }
    };

    try {
      while (completed.size + failed.size + skipped.size < allStepIds.size) {
        // A cancelled, interrupted or timed-out run starts no more steps
        stop.signal.throwIfAborted();
        if (Date.now() > deadline) {
          throw new WorkflowTimeoutError(this.metadata.name, timeoutMs);
        }

        // Find ready steps: all dependsOn are completed, or skipped by their condition
        const ready = readySteps();

        if (ready.length === 0) {
          // Steps still run: wait for one to end, which may make others ready
          if (running.size > 0) {
            await Promise.race(running.values());
            continue;
          }

          // Capture size before skip propagation to detect progress
          const sizeBefore = completed.size + failed.size + skipped.size;

          // Check if we have unresolvable steps (deps on failed steps, or on steps skipped for one)
          const remaining = steps.filter((s) => !completed.has(s.id) && !failed.has(s.id) && !skipped.has(s.id));
          for (const step of remaining) {
            const deps = step.dependsOn ?? [];
            const hasFailedDep = deps.some((d) => failed.has(d) || blocked.has(d));
            if (hasFailedDep) {
              skipped.add(step.id);
              blocked.add(step.id);
              record(step, { outputs: {}, state: 'skipped' });
              this.logger.info(`Skipping step "${step.id}" due to failed dependency`);
            }
          }

          // If no progress after skip propagation, break to avoid infinite loop
          const sizeAfter = completed.size + failed.size + skipped.size;
          if (sizeAfter === sizeBefore) {
            // Deadlock: mark all remaining steps as skipped
            for (const step of remaining) {
              skipped.add(step.id);
              record(step, { outputs: {}, state: 'skipped' });
              this.logger.info(`Skipping step "${step.id}" — unreachable due to deadlock`);
            }
            break;
          }
          continue;
        }

        // Start ready steps, up to maxConcurrency running at once. Without native async context (a browser build)
        // two steps running at once share one request's context stacks, which can't tell them apart and refuse to
        // answer (`AsyncContextOverlapError`), so there they run one at a time.
        const room = limit - running.size;
        for (const step of ready.slice(0, Math.max(room, 0))) {
          running.set(
            step.id,
            runStep(step).finally(() => {
              running.delete(step.id);
              if (!startWhenReady && running.size > 0) this.warnIfStepsWait(readySteps());
            }),
          );
        }
        // By default the steps started together all end before more start (a batch); with `startStepsWhenReady`,
        // each step that ends lets the steps it made ready start at once
        if (startWhenReady) await Promise.race(running.values());
        else await Promise.allSettled(running.values());
      }

      // The last steps' attempts were aborted: the run ends as the signal says, not as failed
      stop.signal.throwIfAborted();
      const completedAt = Date.now();
      const hasFailed = failed.size > 0;

      // Convert Map to Record
      const resultRecord: Record<string, WorkflowStepResult> = {};
      for (const [k, v] of stepResults) {
        resultRecord[k] = v;
      }

      return {
        workflowName: this.metadata.name,
        state: hasFailed ? 'failed' : 'completed',
        stepResults: resultRecord,
        startedAt,
        completedAt,
      };
    } finally {
      // A run that stopped ends once the attempts of its running steps did, as in a batch
      await Promise.allSettled(running.values());
      clearTimeout(timer);
      this.signal?.removeEventListener('abort', followRun);
    }
  }

  /**
   * Warn once per workflow, the first time a run of it keeps a ready step waiting for the other steps of its batch,
   * which `startStepsWhenReady` would have started.
   */
  private warnIfStepsWait(ready: WorkflowStep[]): void {
    const name = this.metadata.name;
    if (ready.length === 0 || warnedBatchWaits.has(name)) return;
    warnedBatchWaits.add(name);
    this.logger.warn(
      `Workflow "${name}": step "${ready[0].id}" is ready but waits for the other steps started with it to end. ` +
        'Set startStepsWhenReady: true to start each step as soon as its dependencies are done; it becomes the ' +
        'default in 2.0.',
    );
  }
}

/**
 * Validate a workflow's steps: unique ids, a `dependsOn` that names only its own steps, and no cycle.
 *
 * @throws WorkflowDagValidationError naming the first problem
 */
export function validateWorkflowDag(steps: WorkflowStep[]): void {
  const ids = new Set(steps.map((s) => s.id));

  // Check for duplicate IDs
  if (ids.size !== steps.length) {
    throw new WorkflowDagValidationError('Workflow has duplicate step IDs');
  }

  // Check for missing dependencies
  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (!ids.has(dep)) {
        throw new WorkflowDagValidationError(`Step "${step.id}" depends on unknown step "${dep}"`);
      }
    }
  }

  // Detect cycles using DFS
  const stepMap = new Map(steps.map((s) => [s.id, s]));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const dfs = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new WorkflowDagValidationError(`Workflow has a cycle involving step "${id}"`);
    }
    visiting.add(id);
    const step = stepMap.get(id);
    if (!step) {
      throw new WorkflowDagValidationError(`Step "${id}" not found during cycle detection`);
    }
    for (const dep of step.dependsOn ?? []) {
      dfs(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };

  for (const step of steps) {
    dfs(step.id);
  }
}
