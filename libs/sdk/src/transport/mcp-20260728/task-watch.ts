import { isEdgeRuntime } from '@frontmcp/utils';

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

type OnState = (record: TaskRecord) => void;

interface Listener {
  onState: OnState;
  /** The state it heard of last, `''` before the first. */
  told: string;
}

function stateOf({ status, lastUpdatedAt, statusMessage, inputRequests }: TaskRecord): string {
  return JSON.stringify([status, lastUpdatedAt, statusMessage, inputRequests]);
}

const isTerminal = ({ status }: TaskRecord) => TERMINAL_TASK_STATUSES.includes(status);

/** Reads one task for all who listen to it, until it ended, its record is gone or the last of them left. */
class TaskWatch {
  private readonly listeners = new Set<Listener>();
  private readonly interval: number;
  private latest: string;
  private isOver = false;
  private isReading = false;
  private mustReadAgain = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopHearing: (() => Promise<void>) | undefined;

  constructor(
    private readonly store: TaskStore,
    private readonly owner: string,
    private readonly task: TaskRecord,
    private readonly onEnd: () => void,
  ) {
    const { taskId, pollIntervalMs = DEFAULT_READ_INTERVAL_MS } = task;
    this.interval = Math.min(Math.max(pollIntervalMs, MIN_READ_INTERVAL_MS), MAX_READ_INTERVAL_MS);
    this.latest = stateOf(task);
    void this.read();
    void store
      .subscribeTerminal(taskId, owner, (record) => record.sessionId === owner && this.tellAll(record))
      .then((unsubscribe) => {
        if (this.isOver) return unsubscribe();
        this.stopHearing = unsubscribe;
        return undefined;
      })
      .catch(() => undefined);
  }

  /** Tells `onState` of `record`, which its caller just read, and then of each change. */
  join(record: TaskRecord, onState: OnState): () => void {
    const listener: Listener = { onState, told: '' };
    this.listeners.add(listener);
    queueMicrotask(() => {
      if (listener.told !== '') return;
      this.tell(listener, record);
      // One of the two reads is older than the other
      if (stateOf(record) !== this.latest) void this.read();
    });
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  }

  private stop(): void {
    if (this.isOver) return;
    this.isOver = true;
    clearTimeout(this.timer);
    this.onEnd();
    void this.stopHearing?.().catch(() => undefined);
  }

  private tell(listener: Listener, record: TaskRecord): void {
    const state = stateOf(record);
    if (this.isOver || listener.told === state || !this.listeners.has(listener)) return;
    listener.told = state;
    try {
      listener.onState(record);
    } catch {
      // The others still hear of it
    }
  }

  private tellAll(record: TaskRecord): void {
    this.latest = stateOf(record);
    for (const listener of [...this.listeners]) this.tell(listener, record);
    if (isTerminal(record)) this.stop();
  }

  private async read(): Promise<void> {
    if (this.isReading) {
      this.mustReadAgain = true;
      return;
    }
    clearTimeout(this.timer);
    this.isReading = true;
    this.mustReadAgain = false;
    try {
      const record = await this.store.get(this.task.taskId, this.owner);
      if (!record) this.stop();
      else if (!this.isOver) this.tellAll(record);
    } catch {
      // The store is away: the next read may find it
    }
    this.isReading = false;
    if (this.isOver) return;
    this.timer = setTimeout(() => void this.read(), this.mustReadAgain ? 0 : this.interval);
    this.timer.unref?.();
  }
}

/** The tasks each store is read for now, by owner and task. */
const watchesOfStores = new WeakMap<TaskStore, Map<string, TaskWatch>>();

/**
 * Tells `onState` how a task is now and after each change, until it ended or its record is gone. The store is read for
 * it, so a task that runs on another instance is watched as well; its end is told as soon as the store hears of it.
 * All who watch one task share one reader, but on a Worker, where a request cannot use the I/O of another.
 */
export function watchTask(store: TaskStore, owner: string, record: TaskRecord, onState: OnState): () => void {
  if (isTerminal(record)) {
    let isListening = true;
    queueMicrotask(() => isListening && onState(record));
    return () => {
      isListening = false;
    };
  }
  const watches = (!isEdgeRuntime() && watchesOfStores.get(store)) || new Map<string, TaskWatch>();
  if (!isEdgeRuntime()) watchesOfStores.set(store, watches);
  const key = JSON.stringify([owner, record.taskId]);
  let watch = watches.get(key);
  if (!watch) {
    watch = new TaskWatch(store, owner, record, () => watches.delete(key));
    watches.set(key, watch);
  }
  return watch.join(record, onState);
}
