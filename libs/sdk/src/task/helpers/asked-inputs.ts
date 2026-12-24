import type { TaskRecord } from '../task.types';

/** Whether the task asks its client for the input `key` names, at this moment. */
export function asksFor(record: Pick<TaskRecord, 'inputRequests'>, key: string): boolean {
  return Object.hasOwn(record.inputRequests ?? {}, key);
}

/** Whether the task asked its client for the input `key` names earlier, and went on since. */
export function askedBefore(record: Pick<TaskRecord, 'askedInputs' | 'inputResponses'>, key: string): boolean {
  return record.askedInputs?.includes(key) === true || Object.hasOwn(record.inputResponses ?? {}, key);
}
