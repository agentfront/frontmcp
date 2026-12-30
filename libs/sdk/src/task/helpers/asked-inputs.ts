import type { TaskRecord } from '../task.types';

/** Whether the task asks its client for the input `key` names, at this moment. */
export function asksFor(record: Pick<TaskRecord, 'inputRequests'>, key: string): boolean {
  return Object.hasOwn(record.inputRequests ?? {}, key);
}
