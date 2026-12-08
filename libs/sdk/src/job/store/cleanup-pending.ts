import { type JobCleanupPending } from './job-state.interface';

/** Whether `current` is the mark `expected`: the same process, which took the cleanup on at the same time. */
export function isCleanupPending(current: JobCleanupPending | undefined, expected: JobCleanupPending): boolean {
  return current?.runner.id === expected.runner.id && current.since === expected.since;
}
