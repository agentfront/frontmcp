import { InternalMcpError, PublicMcpError } from './mcp.error';

/**
 * The caller may not perform this action on the job or workflow
 * (GHSA-58v2-gpcc-jmqv).
 *
 * The message deliberately does NOT distinguish "exists but you may not touch
 * it" from "does not exist": both `execute_job` on a restricted job and
 * `execute_job` on a typo must read the same, or the error itself becomes an
 * enumeration oracle for the restricted job names on a server.
 */
export class JobNotAuthorizedError extends PublicMcpError {
  /** The requested name, for internal logs only — never surfaced publicly. */
  readonly requestedName: string;

  constructor(requestedName: string) {
    super(`Job or workflow "${requestedName}" not found or not permitted`, 'JOB_NOT_AUTHORIZED', 403);
    this.requestedName = requestedName;
  }
}

/** A job given as a script, which FrontMCP does not run: nothing was registered. */
export class ScriptJobNotSupportedError extends PublicMcpError {
  constructor(jobName?: string) {
    super(
      `${jobName === undefined ? 'A job' : `Job "${jobName}"`} can't be a script: FrontMCP runs only jobs declared in code`,
      'SCRIPT_JOB_NOT_SUPPORTED',
      501,
      undefined,
      { say: 'Declare the job as a class with @Job, or run scripts with the CodeCall plugin' },
    );
  }
}

/** A workflow was to be registered at runtime while that is off, as it is without `jobs.allowDynamicRegistration`. */
export class DynamicJobRegistrationDisabledError extends PublicMcpError {
  constructor(kind: 'job' | 'workflow' = 'job') {
    super(
      `Dynamic ${kind} registration is disabled. Enable it with jobs: { allowDynamicRegistration: true }.`,
      'DYNAMIC_REGISTRATION_DISABLED',
      403,
    );
  }
}

/** An attempt of a job ran past its `timeout` (or `jobs.defaultTimeoutMs`); a run whose last attempt did is `timed_out`. */
export class JobTimeoutError extends PublicMcpError {
  constructor(jobName: string, timeoutMs: number) {
    super(`Job "${jobName}" timed out after ${timeoutMs} ms`, 'JOB_TIMEOUT', 504);
  }
}

/** The run was cancelled with `cancel_job`; the run is `cancelled`. */
export class JobCancelledError extends PublicMcpError {
  constructor(runId: string) {
    super(`Run "${runId}" was cancelled`, 'JOB_CANCELLED', 409);
  }
}

/** The run stopped before it finished because its process went away; the run is `interrupted`. */
export class JobInterruptedError extends PublicMcpError {
  constructor(runId: string, why = 'the server shut down') {
    super(`Run "${runId}" was interrupted: ${why}`, 'JOB_INTERRUPTED', 503);
  }
}

/**
 * The run did its work, but the job store refused its result, such as one over the store's size limit; the run is
 * `failed`, without its result and logs.
 */
export class JobResultNotKeptError extends PublicMcpError {
  constructor(runId: string) {
    super(`Run "${runId}" did its work, but its result could not be kept`, 'JOB_RESULT_NOT_KEPT', 500, undefined, {
      say: 'Check what the run did before you start it again: another run does the work once more',
    });
  }
}

/** The job's runner cannot run here: a detached run needs a Node server started from its entry and a shared store. */
export class JobRunnerUnavailableError extends PublicMcpError {
  constructor(jobName: string, why: string, remedy: string, kind: 'Job' | 'Workflow' = 'Job') {
    super(`${kind} "${jobName}" cannot use its runner: ${why}`, 'JOB_RUNNER_UNAVAILABLE', 501, undefined, {
      say: remedy,
    });
  }
}

/**
 * The process of a detached run could not start, or exited before it took the run over; the run is `failed`. The
 * caller reads that it did not start; why (`reason`) is for the server's log, and `getInternalMessage()` carries it.
 */
export class JobRunnerBootError extends PublicMcpError {
  /** Why the runner did not start, as the system or its boot reported it; never sent to a caller. */
  readonly reason: string;

  constructor(runId: string, reason: string) {
    super(`The detached runner of run "${runId}" did not start`, 'JOB_RUNNER_BOOT_FAILED', 503, undefined, {
      say: 'Run the job again; if it keeps failing, check that the server starts from its entry',
      tool: 'execute_job',
    });
    this.reason = reason;
  }

  override getInternalMessage(): string {
    return `${this.message}: ${this.reason}`;
  }
}

/** The server holds as many detached runs as it starts at once, in all or for one caller; nothing was started. */
export class JobRunnerBusyError extends PublicMcpError {
  constructor(name: string, active: number, limit: 'server' | 'caller', kind: 'Job' | 'Workflow' = 'Job') {
    const holder = limit === 'server' ? 'this server holds' : 'you hold';
    super(
      `${kind} "${name}" was not started: ${holder} ${active} detached runs, the most allowed at once`,
      'JOB_RUNNER_BUSY',
      429,
      undefined,
      { say: 'Retry once a detached run has ended, or ask the operator to raise jobs.detached.maxRuns' },
    );
  }
}

/** The caller has as many unfinished background runs as one caller may (`jobs.background`); nothing was started. */
export class JobBackgroundLimitError extends PublicMcpError {
  constructor(name: string, limit: number, kind: 'Job' | 'Workflow' = 'Job') {
    super(
      `${kind} "${name}" was not started: ${limit} background runs of this caller have not ended, the most allowed`,
      'JOB_BACKGROUND_LIMIT',
      429,
      undefined,
      {
        say:
          'Wait until one of them ends, or cancel one; the operator can raise jobs.background.maxRunsPerCaller. ' +
          'Callers that are not signed in are counted together',
        tool: 'get_job_status',
      },
    );
  }
}

/** An attempt waited `jobs.admission.maxWaitMs` for a slot and was not admitted. */
export class JobAdmissionTimeoutError extends PublicMcpError {
  constructor(jobName: string, maxWaitMs: number, waitedFor: string) {
    super(
      `Job "${jobName}" waited ${maxWaitMs} ms to start and was not admitted: ${waitedFor}`,
      'JOB_ADMISSION_TIMEOUT',
      503,
      undefined,
      {
        say: 'Retry once fewer job runs are active, or ask the operator to raise jobs.admission',
      },
    );
  }
}

/** A running attempt lost its machine-wide admission slot (its lease ended unrenewed), so it was stopped. */
export class JobAdmissionLostError extends PublicMcpError {
  constructor(jobName: string, why: string) {
    super(`Job "${jobName}" lost its admission slot and was stopped: ${why}`, 'JOB_ADMISSION_LOST', 503);
  }
}

/**
 * No run with this id, or one the caller may not see: both read the same, so run ids cannot be probed. `get_job_status`,
 * `get_workflow_status` and `cancel_job` all answer an unknown run with it.
 */
export class JobRunNotFoundError extends PublicMcpError {
  readonly runId: string;

  /** @param startedBy The tool that returns run ids for this kind of run, named in the remedy. */
  constructor(runId: string, startedBy: 'execute_job' | 'execute_workflow' = 'execute_job') {
    super(`Run "${runId}" not found`, 'JOB_RUN_NOT_FOUND', 404, undefined, {
      say: `Use a runId that ${startedBy} returned to you`,
    });
    this.runId = runId;
  }

  override publicData(): { runId: string } {
    return { runId: this.runId };
  }
}

/**
 * A job or workflow tool was called on a server whose jobs system is off (`jobs.enabled` is not set), so there are no
 * jobs, workflows or runs to act on.
 */
export class JobsDisabledError extends PublicMcpError {
  constructor(kind: 'job' | 'workflow' = 'job') {
    super(`${kind === 'job' ? 'Jobs' : 'Workflows'} system is not enabled`, 'JOBS_DISABLED', 501, undefined, {
      say: "Ask the server's operator to enable jobs with jobs: { enabled: true }",
    });
  }
}

/** `register_workflow` named a workflow that already exists; nothing was registered. */
export class JobAlreadyExistsError extends PublicMcpError {
  constructor(name: string, kind: 'job' | 'workflow' = 'job') {
    super(`${kind === 'job' ? 'Job' : 'Workflow'} "${name}" already exists`, 'JOB_ALREADY_EXISTS', 409, undefined, {
      say: `Register the ${kind} under another name`,
    });
  }
}

/**
 * `register_workflow` by a caller who keeps as many registered as one caller may, or by an anonymous one when all of
 * them together do (`isShared`); nothing was registered.
 */
export class JobRegistrationLimitError extends PublicMcpError {
  constructor(kind: 'job' | 'workflow', limit: number, isShared = false) {
    super(
      `${isShared ? 'Anonymous callers together keep' : 'A caller keeps'} at most ${limit} ${kind}s registered at runtime`,
      'JOB_REGISTRATION_LIMIT',
      429,
      undefined,
      isShared
        ? { say: `Sign in to register the ${kind}, or register it later: the oldest one makes room after an hour` }
        : { say: `Remove a ${kind} you no longer need, then register this one`, tool: `remove_${kind}` },
    );
  }
}

/** The run already ended, so there is nothing to cancel. */
export class JobRunFinishedError extends PublicMcpError {
  constructor(runId: string, state: string) {
    super(`Run "${runId}" already finished as ${state}`, 'JOB_RUN_FINISHED', 409, undefined, {
      say: 'Read its outcome instead',
      tool: 'get_job_status',
      args: { runId },
    });
  }
}

/** `jobs.store.redis` names a backend the job stores cannot open, such as Upstash; the server refuses to start. */
export class JobStoreNotSupportedError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'JOB_STORE_NOT_SUPPORTED');
    this.name = 'JobStoreNotSupportedError';
  }
}
