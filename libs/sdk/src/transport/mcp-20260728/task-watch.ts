import type { TaskStore } from '../../task/store/task.store';
import type { TaskRecord } from '../../task/task.types';
import { TERMINAL_TASK_STATUSES } from './tasks-extension';

/** The most tasks one `subscriptions/listen` may name: each one is read from the store while the stream is open. */
export const MAX_TASK_SUBSCRIPTIONS = 100;

/** How often a watched task is read: as often as its clients are asked to poll, within these limits. */
const DEFAULT_READ_INTERVAL_MS = 1_000;
const MIN_READ_INTERVAL_MS = 500;
const MAX_READ_INTERVAL_MS = 10_000;

/** The tasks of `owner` among `taskIds`. An unknown one and one of somebody else are left out alike. */
export async function ownTasks(store: TaskStore, owner: string, taskIds: readonly string[]): Promise<TaskRecord[]> {
  const records = await Promise.all([...new Set(taskIds)].map((taskId) => store.get(taskId, owner)));
  return records.filter((record) => record !== null);
}

/**
 * Tells `onState` how a task is now and after each change, until it ended or its record is gone. The store is read for
 * it, so a task that runs on another instance is watched as well; its end is told as soon as the store hears of it.
 */
export function watchTask(
  store: TaskStore,
  owner: string,
  { taskId, pollIntervalMs = DEFAULT_READ_INTERVAL_MS }: TaskRecord,
  onState: (record: TaskRecord) => void,
): () => void {
  const interval = Math.min(Math.max(pollIntervalMs, MIN_READ_INTERVAL_MS), MAX_READ_INTERVAL_MS);
  let isOver = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let told = '';
  let stopHearing: (() => Promise<void>) | undefined;

  const stop = () => {
    if (isOver) return;
    isOver = true;
    clearTimeout(timer);
    void stopHearing?.().catch(() => undefined);
  };
  const tell = (record: TaskRecord) => {
    const state = JSON.stringify([record.status, record.lastUpdatedAt, record.statusMessage]);
    if (isOver || state === told) return;
    told = state;
    onState(record);
    if (TERMINAL_TASK_STATUSES.includes(record.status)) stop();
  };
  const read = async () => {
    try {
      const record = await store.get(taskId, owner);
      if (!record) return stop();
      tell(record);
    } catch {
      // The store is away: the next read may find it
    }
    if (isOver) return;
    timer = setTimeout(() => void read(), interval);
    timer.unref?.();
  };

  void read();
  void store
    .subscribeTerminal(taskId, owner, (record) => record.sessionId === owner && tell(record))
    .then((unsubscribe) => {
      if (isOver) return unsubscribe();
      stopHearing = unsubscribe;
      return undefined;
    })
    .catch(() => undefined);
  return stop;
}
