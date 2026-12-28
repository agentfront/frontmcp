import { FINISHED_JOB_STATES, type JobRunRecord, type UnfinishedRunCondition } from './job-state.interface';

/** Whether a write to an unfinished run applies: the run has not ended, and `condition` still holds. */
export function isUnfinishedRun(run: JobRunRecord, condition: UnfinishedRunCondition = {}): boolean {
  if (FINISHED_JOB_STATES.has(run.state)) return false;
  return condition.ifRunner === undefined || run.runner?.id === condition.ifRunner.id;
}
