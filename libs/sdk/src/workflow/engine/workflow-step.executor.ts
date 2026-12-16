import type { AuthoritiesContextBuilder } from '@frontmcp/auth';

import { type JobEntry } from '../../common/entries/job.entry';
import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { type JobRetryConfig } from '../../common/metadata/job.metadata';
import { type WorkflowStep, type WorkflowStepResult } from '../../common/metadata/workflow.metadata';
import { type FrontMcpContext } from '../../context';
import { InvalidEntityError } from '../../errors';
import { WorkflowJobTimeoutError } from '../../errors/workflow.errors';
import { type JobAdmissionGate } from '../../job/job-admission';
import {
  abortableDelay,
  retryDelayMs,
  runJobAttemptFlow,
  toJobError,
  willRetryJobAttempt,
} from '../../job/job-attempt';
import { type RunOwnerRef } from '../../job/job-run-access';
import { type JobRegistryInterface } from '../../job/job.registry';

export interface WorkflowStepExecutorExtra {
  authInfo: Partial<Record<string, unknown>>;
  contextProviders?: unknown;
  /** The run's request context; each step's attempts run their `jobs:execute-job` flow in it (#705, #700). */
  context?: FrontMcpContext;
  /**
   * The scope's authorities context builder, so a step's permission check
   * resolves roles through the server's own `claimsMapping` rather than a
   * second, divergent notion of where roles live.
   */
  authoritiesContextBuilder?: AuthoritiesContextBuilder;
  /** The stored owner of a detached run, whose WAG entry each step attempt checks; never a credential. */
  runOwner?: RunOwnerRef;
  /** The registrant of a workflow registered at runtime, whose WAG entry each step attempt checks. */
  workflowRegistrant?: RunOwnerRef;
  /** The workflow the steps belong to, as hooks on `jobs:execute-job` see it in `state.workflow`. */
  workflowName?: string;
  /** The workflow run the steps belong to, as hooks on `jobs:execute-job` see it in `state.workflow`. */
  workflowRunId?: string;
  /** The scope's admission (`jobs.admission`); each step attempt waits for a slot. */
  admission?: JobAdmissionGate;
  /** The timeout of a step whose job sets none (`jobs.defaultTimeoutMs`); unset, 300000 ms. `0` sets no limit. */
  defaultTimeoutMs?: number;
  /**
   * The run's signal, aborted when the run is cancelled or interrupted: no step attempt starts after it, and the
   * attempts running are aborted with its reason.
   */
  signal?: AbortSignal;
}

/**
 * Executes a single workflow step by resolving the job and running each attempt of it through the
 * `jobs:execute-job` flow, which checks the STEP JOB's own permissions (GHSA-58v2-gpcc-jmqv) and runs
 * every hook on that flow (#700).
 */
export class WorkflowStepExecutor {
  private readonly jobRegistry: JobRegistryInterface;
  private readonly logger: FrontMcpLogger;
  private readonly extra: WorkflowStepExecutorExtra;

  constructor(jobRegistry: JobRegistryInterface, logger: FrontMcpLogger, extra: WorkflowStepExecutorExtra) {
    this.jobRegistry = jobRegistry;
    this.logger = logger;
    this.extra = extra;
  }

  async executeStep(step: WorkflowStep, input: Record<string, unknown>): Promise<WorkflowStepResult> {
    // Resolve job from registry
    const job = this.jobRegistry.findByName(step.jobName);
    if (!job) {
      throw new InvalidEntityError('job', step.jobName, `a registered job (referenced by step "${step.id}")`);
    }

    // Step override or job default; without either a step is tried once, as `execute_job` runs it
    const retryConfig: JobRetryConfig = step.retry ?? job.metadata.retry ?? {};
    const maxAttempts = retryConfig.maxAttempts ?? 1;

    // Determine timeout (step override or job default)
    const timeout = step.timeout ?? job.metadata.timeout ?? this.extra.defaultTimeoutMs ?? 300_000;

    let lastError: Error | undefined;

    const { signal } = this.extra;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal?.throwIfAborted();
      try {
        const result = await this.executeWithTimeout(job, step, input, timeout, attempt);
        return {
          outputs: (result ?? {}) as Record<string, unknown>,
          state: 'completed',
        };
      } catch (err) {
        lastError = toJobError(err);
        this.logger.warn(`Step "${step.id}" attempt ${attempt}/${maxAttempts} failed: ${lastError.message}`);
        // A result that failed outputSchema, a denial of the step job, or a stopped run is not retried
        if (signal?.aborted || !willRetryJobAttempt(lastError, attempt, maxAttempts)) break;
        await abortableDelay(retryDelayMs(retryConfig, attempt), signal);
      }
    }

    throw lastError ?? new Error(`Step "${step.id}" failed after ${maxAttempts} attempts`);
  }

  /**
   * Run one attempt, racing a timer. On a timeout the attempt is rejected and its flow aborted: a job
   * not started yet never starts, and a started one sees `this.signal` aborted while its flow ends as
   * failed (its `Did('execute')` hooks don't run). The timer does not stop `execute()` itself. A run
   * that stops aborts the attempt too, and the step ends once the attempt's flow did (its job's
   * `cleanup` and its admission slot included), or at the step's timeout at the latest, with the run's reason.
   */
  private executeWithTimeout(
    job: JobEntry,
    step: WorkflowStep,
    input: Record<string, unknown>,
    timeout: number,
    attempt: number,
  ): Promise<unknown> {
    const { context, contextProviders, authInfo, authoritiesContextBuilder, runOwner, workflowName, workflowRunId } =
      this.extra;
    const { admission, workflowRegistrant } = this.extra;
    const abandon = new AbortController();
    const run = this.extra.signal;

    return new Promise<unknown>((resolve, reject) => {
      const stop = (reason: unknown) => {
        abandon.abort(reason);
        reject(reason);
      };
      const timedOut = () => stop(run?.aborted ? run.reason : new WorkflowJobTimeoutError(job.name, timeout));
      const timer = timeout > 0 ? setTimeout(timedOut, timeout) : undefined;
      // The run stopped (cancelled or interrupted): its attempt is aborted with that reason, and waited for until the timer
      const stopped = () => abandon.abort(run?.reason);
      run?.addEventListener('abort', stopped, { once: true });
      const settle = () => {
        clearTimeout(timer);
        run?.removeEventListener('abort', stopped);
      };

      runJobAttemptFlow({
        job,
        input,
        attempt,
        authInfo,
        context,
        contextProviders,
        authoritiesContextBuilder,
        runOwner,
        workflowRegistrant,
        workflow: { name: workflowName, stepId: step.id, runId: workflowRunId },
        signal: abandon.signal,
        admission,
      })
        .then(({ result }) => {
          settle();
          resolve(result);
        })
        .catch((err) => {
          settle();
          reject(run?.aborted ? run.reason : err);
        });
    });
  }
}
