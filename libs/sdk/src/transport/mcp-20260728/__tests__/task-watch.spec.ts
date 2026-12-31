/** All who watch one task share one reader of the store, and each hears of every state once. */
import type { TaskStore } from '../../../task/store/task.store';
import type { TaskRecord } from '../../../task/task.types';
import { watchTask } from '../task-watch';

const recordAt = (at: number, status: TaskRecord['status'] = 'working') =>
  ({ taskId: 't', sessionId: 'ada', status, lastUpdatedAt: new Date(at).toISOString() }) as TaskRecord;

function storeWith(first: TaskRecord) {
  let current: TaskRecord | null = first;
  let onTerminal: ((record: TaskRecord) => void) | undefined;
  const stopHearing = jest.fn(async () => undefined);
  const get = jest.fn(async (): Promise<TaskRecord | null> => current);
  const subscribeTerminal = jest.fn(async (_id: string, _owner: string, cb: (record: TaskRecord) => void) => {
    onTerminal = cb;
    return stopHearing;
  });
  return {
    store: { get, subscribeTerminal } as unknown as TaskStore,
    get,
    stopHearing,
    subscribeTerminal,
    set: (record: TaskRecord | null) => (current = record),
    end: (record: TaskRecord) => onTerminal?.(record),
  };
}

const statesOf = (onState: jest.Mock) => onState.mock.calls.map(([{ lastUpdatedAt }]) => Date.parse(lastUpdatedAt));

describe('watching a task', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    Reflect.deleteProperty(globalThis, 'EdgeRuntime');
  });

  it('reads the store once per interval for all who watch the task of one owner', async () => {
    const { store, get, set, subscribeTerminal, stopHearing } = storeWith(recordAt(1));
    const listeners = Array.from({ length: 50 }, () => jest.fn());
    const leave = listeners.map((onState) => watchTask(store, 'ada', recordAt(1), onState));
    const leaveOther = watchTask(store, 'omar', recordAt(1), jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(2);

    set(recordAt(2));
    await jest.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(4);
    for (const onState of listeners) expect(statesOf(onState)).toEqual([1, 2]);

    leaveOther();
    for (const stop of leave.slice(1)) stop();
    set(recordAt(3));
    await jest.advanceTimersByTimeAsync(1_000);
    expect(statesOf(listeners[0])).toEqual([1, 2, 3]);
    expect(statesOf(listeners[1])).toEqual([1, 2]);

    leave[0]();
    get.mockClear();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(get).not.toHaveBeenCalled();
    expect([subscribeTerminal.mock.calls.length, stopHearing.mock.calls.length]).toEqual([2, 2]);
  });

  it('tells one who comes later the state it read, and reads again when others know another', async () => {
    const { store, get, set } = storeWith(recordAt(1));
    const early = jest.fn();
    const late = jest.fn();
    watchTask(store, 'ada', recordAt(1), early);
    await jest.advanceTimersByTimeAsync(400);
    set(recordAt(3));

    watchTask(store, 'ada', recordAt(2), late);
    await jest.advanceTimersByTimeAsync(0);
    expect(statesOf(late)).toEqual([2, 3]);
    expect(statesOf(early)).toEqual([1, 3]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('tells a second question that was asked in the same millisecond', async () => {
    const asking = (key: string): TaskRecord => ({
      ...recordAt(1, 'input_required'),
      inputRequests: { [key]: { method: 'elicitation/create' } },
    });
    const { store, set } = storeWith(asking('a'));
    const onState = jest.fn();
    const leave = watchTask(store, 'ada', asking('a'), onState);
    await jest.advanceTimersByTimeAsync(0);
    set(asking('b'));
    await jest.advanceTimersByTimeAsync(1_000);
    leave();

    expect(onState.mock.calls.map(([{ inputRequests }]) => Object.keys(inputRequests))).toEqual([['a'], ['b']]);
  });

  it('tells the end to all, also after one of them threw, and reads no more', async () => {
    const { store, get, end } = storeWith(recordAt(1));
    const broken = jest.fn(() => {
      throw new Error('closed');
    });
    const onState = jest.fn();
    watchTask(store, 'ada', recordAt(1), broken);
    watchTask(store, 'ada', recordAt(1), onState);
    await jest.advanceTimersByTimeAsync(0);

    end(recordAt(2, 'completed'));
    expect(statesOf(onState)).toEqual([1, 2]);
    get.mockClear();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(get).not.toHaveBeenCalled();

    const after = jest.fn();
    watchTask(store, 'ada', recordAt(2, 'completed'), after);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(statesOf(after)).toEqual([2]);
    expect(get).not.toHaveBeenCalled();
  });

  it('gives each request on a Worker a reader of its own', async () => {
    Object.assign(globalThis, { EdgeRuntime: 'test' });
    const { store, get } = storeWith(recordAt(1));
    const listeners = [jest.fn(), jest.fn()];
    for (const onState of listeners) watchTask(store, 'ada', recordAt(1), onState);
    await jest.advanceTimersByTimeAsync(0);

    expect(get).toHaveBeenCalledTimes(2);
    for (const onState of listeners) expect(statesOf(onState)).toEqual([1]);
  });
});
