import { type FrontMcpFetchInit } from '@frontmcp/auth';
import { type FuncType, type Type } from '@frontmcp/di';

import { requestConnectionOf } from '../../notification/request-connection';
import { type CallSurface } from '../availability';
import { type ToolInputOf, type ToolOutputOf } from '../decorators';
import { type ToolInputType, type ToolOutputType } from '../metadata';
import { type JobMetadata } from '../metadata/job.metadata';
import { type JobEsmTargetRecord, type JobRemoteRecord } from '../records/job.record';
import { ExecutionContextBase, type ExecutionContextBaseArgs } from './execution-context.interface';
import { FlowControl } from './flow.interface';

export type JobType<T = unknown> = Type<T> | FuncType<T> | string | JobEsmTargetRecord | JobRemoteRecord;

export type JobCtorArgs<In> = ExecutionContextBaseArgs & {
  metadata: JobMetadata;
  input: In;
  attempt: number;
  /** Aborted when the attempt stops before it finishes: it timed out, the run was cancelled, or the server shut down. */
  signal?: AbortSignal;
  /** Records what `progress()` reports on the attempt's run; a workflow step has none. */
  onProgress?: (progress: { progress: number; total?: number; message?: string }) => Promise<void>;
  /**
   * Where `progress()` notifies, before protocol 2026-07-28: the progress token (`_meta.progressToken`) and the
   * JSON-RPC id of the call that runs the job inline. A background run has none.
   */
  progressTarget?: JobProgressTarget;
  /** Keeps each line `log()` writes on the attempt's run as it is written; a workflow step has none. */
  onLog?: (line: string) => void;
};

/** The call a job's `progress()` notifies about: its progress token, and its JSON-RPC request id. */
export interface JobProgressTarget {
  token: string | number;
  requestId?: string | number;
}

export abstract class JobContext<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
  In = ToolInputOf<{ inputSchema: InSchema }>,
  Out = ToolOutputOf<{ outputSchema: OutSchema }>,
> extends ExecutionContextBase<Out> {
  protected readonly jobId: string;
  protected readonly jobName: string;
  readonly metadata: JobMetadata;

  private _input: In;
  private _output?: Out;
  private readonly _attempt: number;
  private readonly _logs: string[] = [];
  private readonly onProgress?: JobCtorArgs<In>['onProgress'];
  private readonly progressTarget?: JobProgressTarget;
  private readonly onLog?: (line: string) => void;

  /**
   * Aborted when the attempt stops before it finishes, with the reason as `signal.reason`: a
   * `JobTimeoutError` (or a workflow step's `WorkflowJobTimeoutError`), a `JobCancelledError` from
   * `cancel_job`, or a `JobInterruptedError` when the server shuts down. The run ends at once, while
   * `execute()` itself keeps going until it returns: pass the signal to `fetch` and other cancellable
   * work, or check it, and undo what is left in the job's `cleanup`.
   */
  declare readonly signal?: AbortSignal;

  constructor(args: JobCtorArgs<In>) {
    const { metadata, input, providers, logger, attempt, signal, onProgress, runId, progressTarget, onLog } = args;
    super({
      providers,
      logger: logger.child(`job:${metadata.id ?? metadata.name}`),
      authInfo: args.authInfo,
      signal,
      runId,
    });
    this.jobName = metadata.name;
    this.jobId = metadata.id ?? metadata.name;
    this.metadata = metadata;
    this._input = input;
    this._attempt = attempt;
    this.onProgress = onProgress;
    this.progressTarget = progressTarget;
    this.onLog = onLog;
  }

  abstract execute(input: In): Promise<Out>;

  /** Like {@link ExecutionContextBase.fetch}, and also aborted with {@link signal}. */
  override fetch(input: RequestInfo | URL, init?: FrontMcpFetchInit | RequestInit): Promise<Response> {
    const context = this.fetchContext(init);
    if (context && this.signal) return context.fetch(input, init, this.signal);
    return super.fetch(input, init);
  }

  get input(): In {
    return this._input;
  }

  get output(): Out | undefined {
    return this._output;
  }

  set output(v: Out | undefined) {
    this._output = v;
  }

  /** Current retry attempt number (1-based). */
  get attempt(): number {
    return this._attempt;
  }

  /** Log a message within the job execution. A functional job calls it as `ctx.log()`. */
  log(message: string): void {
    const line = `[${new Date().toISOString()}] ${message}`;
    this._logs.push(line);
    this.onLog?.(line);
    this.logger.info(message);
  }

  /**
   * Report progress: it is kept on the run (`get_job_status` and `job://runs/{runId}` serve it, and the resource's
   * subscribers are told), and, for a run `execute_job` runs inline whose caller sent a progress token
   * (`_meta.progressToken`), sent to that caller as a `notifications/progress` under its token. A background run's
   * progress is only kept: its call has ended. Returns false when it was neither kept nor sent. A functional job
   * calls it as `ctx.progress()`.
   */
  async progress(pct: number, total?: number, msg?: string): Promise<boolean> {
    const recorded = this.onProgress ? await this.recordProgress({ progress: pct, total, message: msg }) : false;
    // Protocol 2026-07-28: on the response stream of the call that runs the job, which owns its progress token
    const sink = this.tryGetContext()?.getRequestNotificationSink?.();
    if (sink) return sink.progress(pct, total, msg) || recorded;
    // Earlier protocols: to the session, under the token of the call that runs the job inline
    const target = this.progressTarget;
    const sessionId = this.authInfo.sessionId;
    if (!target || !sessionId) {
      this.logger.debug('Cannot send progress: the call that runs the job sent no progress token');
      return recorded;
    }
    const sent = this.scope.notifications.sendProgressNotification(
      sessionId,
      target.token,
      pct,
      total,
      msg,
      target.requestId,
      requestConnectionOf(this.authInfo),
    );
    return sent || recorded;
  }

  private async recordProgress(progress: { progress: number; total?: number; message?: string }): Promise<boolean> {
    try {
      await this.onProgress?.(progress);
      return true;
    } catch (error) {
      this.logger.warn(
        `Could not record progress on the run: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /** Immediately respond with a value and stop execution. */
  respond(value: Out): never {
    this._output = value;
    FlowControl.respond<Out>(value);
  }

  /** Get all logs recorded during execution. */
  getLogs(): readonly string[] {
    return this._logs;
  }

  /** @internal Keep the log lines the job wrote where `execute()` ran, a worker thread. */
  keepLogs(lines: readonly string[]): void {
    this._logs.push(...lines);
    for (const line of lines) this.onLog?.(line);
  }

  /** A job (or a workflow step running it) calls tools on the `'job'` surface. */
  protected override callToolSurface(): CallSurface {
    return 'job';
  }
}
