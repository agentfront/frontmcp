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

  const turn = (run: (context: { signal: AbortSignal }) => unknown) =>
    runDutyIfDue(
      { label: 'Duty "sweep"', key: 'sweep', leaseMs: 30_000, everyMs: 60_000, logger: { warn }, run },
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

  it('is waited for no longer than a moment when it goes on all the same, and its lease runs out by itself', async () => {
    let hasTurned = false;
    void turn(() => new Promise(() => undefined)).then(() => (hasTurned = true));

    await jest.advanceTimersByTimeAsync(CLOCKED_RUN_LIMIT_MS + CLOCKED_RUN_WIND_DOWN_MS + 1_000);

    expect(hasTurned).toBe(true);
    expect(warn).toHaveBeenCalledWith('Duty "sweep" did not end within 14 minutes');
    await expect(storage.exists('sweep')).resolves.toBe(true);
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(storage.exists('sweep')).resolves.toBe(false);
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
