import { type Scope } from '../scope';
import { type BackgroundRunAddress, type HandedOverRun } from './background-run.types';
import { callerOf } from './run-caller';

/** The server built where a run was handed over to. */
export interface HandedOverRunServer {
  scopes: readonly Scope[];
  /** The platform's bindings there (a Durable Object's `env`). */
  platformEnv: unknown;
}

/** A run of any kind, where it was handed over to. */
export interface HandedOverWork {
  /** Runs it, unless its record says that it may not start (any more); resolves once it is over. */
  run(run: HandedOverRun, startedAt: number): Promise<void>;
  /** Reads the run's record and stops the run when it was cancelled or ended. */
  lookAgain(): Promise<void>;
  /** Ends a run that was started before and did not end itself. Nothing is run again. */
  endUnfinished(): Promise<void>;
}

/**
 * The work `address` names, on the scope that handed it over; undefined when the server has it no more. Never another
 * scope: it may hold a different tool under the same name.
 */
export async function handedOverWork(
  { scopes, platformEnv }: HandedOverRunServer,
  address: BackgroundRunAddress,
): Promise<HandedOverWork | undefined> {
  const { kind, runId, scopeId, server } = address;
  const scope = scopes.find(({ id, metadata }) => id === scopeId && metadata.info.name === server);
  if (!scope) {
    scopes[0]?.logger.error('A background run did not go on: the server has the endpoint of its call no more', {
      kind,
      runId,
      scopeId,
    });
    return undefined;
  }
  if (kind === 'task') {
    const { HandedOverTask } = await import('../task/runtime/handed-over-task.js');
    return new HandedOverTask(scope, address, platformEnv);
  }
  const { HandedOverJob } = await import('../job/runner/handed-over-job.js');
  return new HandedOverJob(scope, address, platformEnv);
}

/** Whether `run` was sealed by this server for exactly the run it names. */
export function isSealedRun(run: HandedOverRun): boolean {
  return callerOf(run) !== undefined;
}
