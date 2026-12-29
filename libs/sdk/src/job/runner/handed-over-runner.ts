import { LOST_RUN_MARGIN_MS, RUN_ENDS_WITHIN_MS } from '../../background-run/background-run.types';
import { type JobRunnerInfo } from '../store/job-state.interface';

/** How long the runner of a run that started counts as alive. */
export const STARTED_RUNNER_SECONDS = (RUN_ENDS_WITHIN_MS + LOST_RUN_MARGIN_MS) / 1000;

/** The runner of a run that was handed over and has not started. */
export function waitingRunnerOf(runId: string): JobRunnerInfo {
  return { kind: 'durable-object', id: `${runId}:waiting`, pid: 0 };
}

/** The runner of a run that started where it was handed over to: another one, so that it starts once. */
export function startedRunnerOf(runId: string): JobRunnerInfo {
  return { kind: 'durable-object', id: `${runId}:started`, pid: 0 };
}
