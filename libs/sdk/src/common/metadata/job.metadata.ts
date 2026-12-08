import { internalZ as z } from '@frontmcp/lazy-zod';

import { type JsonSchemaObject } from '../../schema/entry-schema.types';
import { type JobContext } from '../interfaces/job.interface';
import { type RawZodShape } from '../types';
import { type ToolInputType, type ToolOutputType } from './tool.metadata';

declare global {
  /**
   * Declarative metadata extends to the Job decorator.
   */
  interface ExtendFrontMcpJobMetadata {}
}

// ============================================
// Job Permission Model
// ============================================

/**
 * What a permission rule gates:
 * - `create` submitting a new run: `execute_job`, `execute_workflow`, a webhook or an event, checked once, with
 *   `execute`, before the run exists. A workflow step doesn't submit a run of its job, so it isn't checked there;
 * - `execute` running the entry: when a run is submitted, then each attempt and each workflow step's job;
 * - `read` reading another caller's runs;
 * - `update` modifying an entry registered at runtime (`update_job`, `update_workflow`);
 * - `delete` cancelling another caller's runs, or removing an entry registered at runtime;
 * - `list` seeing the entry in `list_jobs` / `list_workflows`, which also hide one the caller may not submit.
 */
export type JobPermissionAction = 'create' | 'read' | 'update' | 'delete' | 'execute' | 'list';

export interface JobPermission {
  /** The action the rule gates (see {@link JobPermissionAction}). */
  action: JobPermissionAction;
  roles?: string[];
  scopes?: string[];
  custom?: (authInfo: Partial<Record<string, unknown>>) => boolean | Promise<boolean>;
}

const jobPermissionSchema = z.object({
  action: z.enum(['create', 'read', 'update', 'delete', 'execute', 'list']),
  roles: z.array(z.string()).optional(),
  scopes: z.array(z.string()).optional(),
  custom: z.function().optional(),
});

// ============================================
// Job Retry Configuration
// ============================================

export interface JobRetryConfig {
  /** Maximum number of retry attempts. Default: 3 */
  maxAttempts?: number;
  /** Initial backoff delay in ms. Default: 1000 */
  backoffMs?: number;
  /** Backoff multiplier. Default: 2 */
  backoffMultiplier?: number;
  /** Maximum backoff delay in ms. Default: 60000 */
  maxBackoffMs?: number;
}

const jobRetryConfigSchema = z.object({
  maxAttempts: z.number().int().min(1).optional().default(3),
  backoffMs: z.number().int().min(0).optional().default(1000),
  backoffMultiplier: z.number().min(1).optional().default(2),
  maxBackoffMs: z.number().int().min(0).optional().default(60000),
});

// ============================================
// Job Cleanup
// ============================================

/** Why an attempt stopped before it finished: the server shut down, it ran past its timeout, or the run was cancelled. */
export type JobInterruptReason = 'interrupt' | 'timeout' | 'cancel';

/** Undo what an interrupted attempt left behind; `job` is that attempt's instance (read `job.input` as your input type). */
export type JobCleanup = (
  job: JobContext<ToolInputType, ToolOutputType, unknown, unknown>,
  reason: JobInterruptReason,
) => void | Promise<void>;

/** A cleanup with its own time limit. */
export interface JobCleanupOptions {
  run: JobCleanup;
  /** How long the cleanup may take before the run ends without waiting for it. @default 3000 */
  timeoutMs?: number;
}

/** The longest delay `setTimeout` keeps: a longer one fires after 1 ms, so a job would time out at once. */
export const MAX_JOB_TIMER_MS = 2_147_483_647;

export const timerLimitMessage = (field: string) => `${field} must be at most ${MAX_JOB_TIMER_MS} ms (about 24.8 days)`;

const jobCleanupSchema = z.union([
  z.function(),
  z.object({
    run: z.function(),
    timeoutMs: z.number().int().positive().max(MAX_JOB_TIMER_MS, timerLimitMessage('cleanup.timeoutMs')).optional(),
  }),
]);

// ============================================
// Job Runner
// ============================================

/**
 * Where an attempt's `execute()` runs: `'inline'` on the server's event loop, `'worker'` in a worker thread of the
 * server's offload pool (no DI container there, as for `this.offload()`), `'detached'` in a process of its own that
 * outlives the server and keeps the run in the job store.
 */
export type JobRunner = 'inline' | 'worker' | 'detached';

export const jobRunnerSchema = z.enum(['inline', 'worker', 'detached'], {
  message: "runner must be 'inline', 'worker' or 'detached'",
});

// ============================================
// Job Metadata
// ============================================

/**
 * Declarative metadata describing what a Job contributes.
 * Jobs are pure executable units with strict input/output schemas.
 */
export interface JobMetadata<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
> extends ExtendFrontMcpJobMetadata {
  /**
   * Optional unique identifier for the job. When set, it is the name the job runs under (its runs'
   * `jobName`, its entry in `list_jobs`); `execute_job` and workflow steps find it by its `name` too.
   * If omitted, derived from the class or file name.
   */
  id?: string;

  /**
   * Human-readable name of the job, used in UIs, logs, and discovery.
   */
  name: string;

  /**
   * Short summary describing what the job does.
   */
  description?: string;

  /**
   * The expected input: a Zod raw shape, any Standard Schema (Zod, Valibot, ArkType, ...) or a JSON Schema object. REQUIRED.
   */
  inputSchema: InSchema;

  /**
   * The JSON Schema the job lists for `inputSchema`, for a Standard Schema that gives none itself.
   */
  inputJsonSchema?: JsonSchemaObject;

  /**
   * The expected output: an output literal, a Zod schema or raw shape, any other Standard Schema or a JSON Schema object. REQUIRED.
   */
  outputSchema: OutSchema;

  /**
   * The JSON Schema the job lists for `outputSchema`, for a Standard Schema that gives none itself.
   */
  outputJsonSchema?: JsonSchemaObject;

  /**
   * How long one attempt may run, in milliseconds, before it ends with `JobTimeoutError`; a run whose
   * last attempt timed out is `timed_out`. It counts from the start of `execute()` and bounds the check of
   * its result against `outputSchema` too. `0` means no limit. Default: `jobs.defaultTimeoutMs`
   * (300000, 5 min).
   */
  timeout?: number;

  /**
   * Runs when an attempt is interrupted (the server shuts down), times out or is cancelled, with the
   * attempt's instance, while `this.signal` is aborted. Its failure is logged and never changes how the
   * run ends. Pass `{ run, timeoutMs }` to bound it other than by the default 3000 ms.
   */
  cleanup?: JobCleanup | JobCleanupOptions;

  /** Where the job's attempts run. Default: `jobs.runner`, else `'inline'`. */
  runner?: JobRunner;

  /**
   * Retry configuration for failed executions.
   */
  retry?: JobRetryConfig;

  /**
   * Tags for categorization and filtering.
   */
  tags?: string[];

  /**
   * Labels for fine-grained categorization.
   */
  labels?: Record<string, string>;

  /**
   * If true, the job will not be shown in discovery/listing.
   * Default: false
   */
  hideFromDiscovery?: boolean;

  /**
   * Permission rules for this job.
   */
  permissions?: JobPermission[];
}

export const frontMcpJobMetadataSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    inputSchema: z.instanceof(Object),
    inputJsonSchema: z.record(z.string(), z.unknown()).optional(),
    outputSchema: z.instanceof(Object),
    outputJsonSchema: z.record(z.string(), z.unknown()).optional(),
    timeout: z.number().int().min(0).max(MAX_JOB_TIMER_MS, timerLimitMessage('timeout')).optional(),
    cleanup: jobCleanupSchema.optional(),
    runner: jobRunnerSchema.optional(),
    retry: jobRetryConfigSchema.optional(),
    tags: z.array(z.string().min(1)).optional(),
    labels: z.record(z.string(), z.string()).optional(),
    hideFromDiscovery: z.boolean().optional().default(false),
    permissions: z.array(jobPermissionSchema).optional(),
  } satisfies RawZodShape<JobMetadata, ExtendFrontMcpJobMetadata>)
  .passthrough();
