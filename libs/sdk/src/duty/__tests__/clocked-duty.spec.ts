import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import { CLOCKED_RUN_LIMIT_MS, CLOCKED_RUN_WIND_DOWN_MS, runDutyIfDue } from '../clocked-duty';
import { loadCronSchedule } from '../cron-schedule';

describe('a duty that a clock starts', () => {
  const warn = jest.fn();
  let storage: RootStorage;

  beforeEach(async () => {
    jest.useFakeTimers();
    warn.mockReset();
    storage = createMemoryStorage();
    await storage.connect();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await storage.disconnect();
  });

  const turn = (run: (context: { signal: AbortSignal }) => unknown, stopped?: AbortSignal) =>
    runDutyIfDue(
      { label: 'Duty "sweep"', key: 'sweep', leaseMs: 30_000, everyMs: 60_000, logger: { warn }, stopped, run },
      storage,
    );

  it('is not started again while it runs, however long, and is at the next minute after that', async () => {
    let endRun: () => void = () => undefined;
    const run = jest.fn(() => new Promise<void>((resolve) => (endRun = resolve)));
    const first = turn(run);

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    await turn(run);
    expect(run).toHaveBeenCalledTimes(1);
    endRun();
    await first;
    const last = turn(run);
    await jest.advanceTimersByTimeAsync(1);

    expect(run).toHaveBeenCalledTimes(2);
    endRun();
    await last;
    expect(warn).not.toHaveBeenCalled();
  });

  it('is told to stop at its limit, and gives its lease back as it ends', async () => {
    let stoppedAfter: number | undefined;
    const startedAt = Date.now();
    const turning = turn(
      ({ signal }) =>
        new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => {
            stoppedAfter = Date.now() - startedAt;
            resolve();
          }),
        ),
    );

    await jest.advanceTimersByTimeAsync(CLOCKED_RUN_LIMIT_MS + 1_000);
    await turning;

    expect(stoppedAfter).toBe(CLOCKED_RUN_LIMIT_MS);
    await expect(storage.exists('sweep')).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails when it goes on after its limit all the same, and its lease runs out by itself', async () => {
    const failed = jest.fn();
    void turn(() => new Promise(() => undefined)).catch(failed);

    await jest.advanceTimersByTimeAsync(CLOCKED_RUN_LIMIT_MS + CLOCKED_RUN_WIND_DOWN_MS + 1_000);

    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: 'it did not end within 14 minutes' }));
    await expect(storage.exists('sweep')).resolves.toBe(true);
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(storage.exists('sweep')).resolves.toBe(false);
  });
});

describe('the turn of a duty that a clock starts', () => {
  const options = { label: 'Duty "sweep"', key: 'sweep', leaseMs: 30_000, logger: { warn: jest.fn() } };
  let storage: RootStorage;

  beforeEach(async () => {
    storage = createMemoryStorage();
    await storage.connect();
  });

  afterEach(() => storage.disconnect());

  it('fails when the store does not give the lease, and does not when another isolate has it', async () => {
    const run = jest.fn();
    await storage.set('sweep', 'another isolate');
    await expect(runDutyIfDue({ ...options, run }, storage)).resolves.toBeUndefined();

    jest.spyOn(storage, 'set').mockRejectedValue(new Error('the database is locked'));
    await expect(runDutyIfDue({ ...options, run }, storage)).rejects.toThrow('the database is locked');

    expect(run).not.toHaveBeenCalled();
  });

  it('ends with what the duty belongs to: the run is told, and none starts after that', async () => {
    const stopping = new AbortController();
    const run = jest.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
    );
    const turning = runDutyIfDue({ ...options, stopped: stopping.signal, run }, storage);
    while (run.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));

    stopping.abort();
    await turning;
    await storage.delete('sweep:ran');
    await runDutyIfDue({ ...options, stopped: stopping.signal, run }, storage);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('starts no run when the stop comes while it is noted', async () => {
    const stopping = new AbortController();
    const run = jest.fn();
    const { setIfAbsent } = storage;
    jest.spyOn(storage, 'setIfAbsent').mockImplementation(async (key, ...rest) => {
      const isStored = await setIfAbsent.call(storage, key, ...rest);
      if (key === 'sweep:ran') stopping.abort();
      return isStored;
    });

    await runDutyIfDue({ ...options, stopped: stopping.signal, run }, storage);

    expect(stopping.signal.aborted).toBe(true);
    expect(run).not.toHaveBeenCalled();
    await expect(storage.exists('sweep')).resolves.toBe(false);
  });
});

describe('the last time of a duty that a clock starts', () => {
  it.each([
    ['a duty that never ran', undefined],
    ['a duty that ran before', '0'],
  ])('stays as another isolate noted it while the store was slow to answer this one, for %s', async (_, before) => {
    const storage = createMemoryStorage();
    await storage.connect();
    if (before) await storage.set('sweep:ran', before);
    const run = jest.fn();
    const { get } = storage;
    jest.spyOn(storage, 'get').mockImplementation(async (key) => {
      const lastTime = await get.call(storage, key);
      await storage.set('sweep:ran', 'noted by another isolate');
      return lastTime;
    });

    await runDutyIfDue(
      { label: 'Duty "sweep"', key: 'sweep', leaseMs: 30_000, logger: { warn: jest.fn() }, run },
      storage,
    );

    expect(run).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    await expect(storage.get('sweep:ran')).resolves.toBe('noted by another isolate');
    await storage.disconnect();
  });
});

describe('a scheduled time that is owed until its run ended', () => {
  const NINE = Date.parse('2027-03-01T09:00:00Z');
  let storage: RootStorage;

  beforeEach(async () => {
    jest.useFakeTimers({ now: NINE - 60_000 });
    storage = createMemoryStorage();
    await storage.connect();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await storage.disconnect();
  });

  const turnOf = async (run: (context: unknown, scheduledAt: number) => unknown) => {
    const cron = await loadCronSchedule({ expression: '0 9 * * *', timezone: 'UTC' });
    const logger = { warn: jest.fn() };
    const options = { label: 'Digest', key: 'digest', leaseMs: 30_000, cron, owedUntilRun: true, logger, run };
    return () => runDutyIfDue(options, storage);
  };

  it('is taken again when its run was cut off, and by nobody once it ended', async () => {
    const taken: number[] = [];
    let isCutOff = true;
    const turn = await turnOf((_context, scheduledAt) => {
      taken.push(scheduledAt);
      if (isCutOff) throw new Error('the isolate stopped');
    });
    await turn();
    jest.setSystemTime(NINE + 1_000);

    await expect(turn()).rejects.toThrow('the isolate stopped');
    isCutOff = false;
    await turn();
    await turn();

    expect(taken).toEqual([NINE, NINE]);
  });
});
