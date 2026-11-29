/**
 * The in-memory job store, the default without Redis or SQLite: it keeps a finished run for a day after its last
 * write, as the other stores do, and at most a bounded number of finished runs.
 */
import { type JobRunRecord } from '../store/job-state.interface';
import { MEMORY_JOB_MAX_FINISHED_RUNS, MemoryJobStateStore } from '../store/memory-job-state.store';

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;

function run(runId: string, overrides: Partial<JobRunRecord> = {}): JobRunRecord {
  return {
    runId,
    jobId: 'report',
    jobName: 'report',
    state: 'pending',
    input: { rows: 10 },
    startedAt: Date.now(),
    attempt: 1,
    maxAttempts: 1,
    logs: [],
    background: true,
    ...overrides,
  };
}

describe('MemoryJobStateStore', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps a finished run for a day after its last write, then lets it go', async () => {
    const store = new MemoryJobStateStore();
    await store.createRun(run('done'));
    await store.updateRun('done', { state: 'completed', result: { total: 10 }, completedAt: Date.now() });

    jest.setSystemTime(NOW + DAY_MS - 1);
    expect(await store.getRun('done')).toEqual(expect.objectContaining({ state: 'completed' }));

    jest.setSystemTime(NOW + DAY_MS);
    expect(await store.getRun('done')).toBeNull();
    expect(await store.listRuns()).toEqual([]);
  });

  it('keeps an unfinished run however old it is', async () => {
    const store = new MemoryJobStateStore();
    await store.createRun(run('running', { state: 'running' }));

    jest.setSystemTime(NOW + 30 * DAY_MS);
    await store.createRun(run('next'));

    expect(await store.getRun('running')).toEqual(expect.objectContaining({ state: 'running' }));
  });

  it('counts the retention from the last write, and takes its own ttlSeconds', async () => {
    const store = new MemoryJobStateStore({ ttlSeconds: 60 });
    await store.createRun(run('done', { state: 'failed' }));

    jest.setSystemTime(NOW + 50_000);
    await store.updateRun('done', { logs: ['read again'] });
    jest.setSystemTime(NOW + 100_000);

    expect(await store.getRun('done')).toEqual(expect.objectContaining({ logs: ['read again'] }));
    jest.setSystemTime(NOW + 110_000);
    expect(await store.getRun('done')).toBeNull();
  });

  it('keeps at most maxFinishedRuns finished runs, letting the oldest go first', async () => {
    const store = new MemoryJobStateStore({ maxFinishedRuns: 2 });
    await store.createRun(run('waiting'));
    for (const runId of ['first', 'second', 'third']) {
      await store.createRun(run(runId));
      await store.updateRun(runId, { state: 'completed', completedAt: Date.now() });
    }

    const kept = (await store.listRuns()).map((record) => record.runId).sort();

    expect(kept).toEqual(['second', 'third', 'waiting']);
    expect(MEMORY_JOB_MAX_FINISHED_RUNS).toBe(1_000);
  });

  it('forgets the cancel and the claim of a run it let go', async () => {
    const store = new MemoryJobStateStore({ ttlSeconds: 1 });
    await store.createRun(run('cancelled'));
    await store.requestCancel('cancelled');
    await store.claimRun('cancelled');
    await store.updateRun('cancelled', { state: 'cancelled' });

    jest.setSystemTime(NOW + 1_000);
    await store.createRun(run('cancelled'));

    expect(await store.isCancelRequested('cancelled')).toBe(false);
    expect(await store.claimRun('cancelled')).toBe(true);
  });
});
