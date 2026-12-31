import { isPastItsTime, START_WITHIN_MS } from '../../background-run/background-run.types';
import { MCP_ERROR_CODES } from '../../errors/mcp.error';
import type { TaskStore } from '../store/task.store';
import type { TaskRecord } from '../task.types';

/**
 * Ends a task whose run can neither start nor end any more, unless the run started or ended meanwhile.
 * Whether the record was past its time: the store then has a newer one.
 */
export async function endIfLost(store: TaskStore, record: TaskRecord): Promise<boolean> {
  const { taskId, sessionId, status, executor, handOver } = record;
  if (status !== 'working' || !executor || !isPastItsTime(executor)) return false;
  const ended = await store.update(taskId, sessionId, endOfLostTask(record), {
    ifStatus: ['working'],
    ifHandOver: handOver,
    ifStarted: hasStarted(record),
    ifEndsBy: executor.endsBy,
  });
  if (ended) {
    await store.publishTerminal(ended);
    // A process that was only suspended stops the run once it goes on
    await store.publishCancel(taskId, sessionId);
  }
  return true;
}

/** How a task ends when its run did not end itself. It is not run again. */
export function endOfLostTask(record: TaskRecord): Pick<TaskRecord, 'status' | 'statusMessage' | 'outcome'> {
  if (!hasStarted(record)) return failedTask('The task did not start.');
  const what =
    record.executor?.host === 'in-process' ? 'The server that ran the task stopped' : 'The platform ended the run';
  return failedTask(`${what} before it finished. The task is not run again.`);
}

/** Whether the run of the task's last hand-over has started. */
function hasStarted({ executor }: TaskRecord): boolean {
  return executor?.endsBy !== undefined;
}

/** The end of a task that fails with `message`, outside its tool. */
export function failedTask(message: string): Pick<TaskRecord, 'status' | 'statusMessage' | 'outcome'> {
  return {
    status: 'failed',
    statusMessage: message,
    outcome: { kind: 'error', error: { code: MCP_ERROR_CODES.INTERNAL_ERROR, message } },
  };
}

/** What a handed-over task that goes on has of its next run: no earlier hand-over counts from here on. */
export function nextHandOver({ handOver = 0 }: TaskRecord): Pick<TaskRecord, 'executor' | 'handOver'> {
  return { executor: { host: 'durable-object', startBy: Date.now() + START_WITHIN_MS }, handOver: handOver + 1 };
}
