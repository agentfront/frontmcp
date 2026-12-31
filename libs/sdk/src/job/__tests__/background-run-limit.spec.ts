import { WorkflowTriggerPrincipal } from '../../common';
import { JobStoreNotSupportedError } from '../../errors';
import { backgroundCallerOf, BackgroundRunLimit } from '../background-run-limit';
import { type JobExecutionState, type JobRunRecord, type JobStateStore } from '../store/job-state.interface';
import { MemoryJobStateStore } from '../store/memory-job-state.store';

const runOf = (runId: string, state: JobExecutionState = 'pending') =>
  ({ runId, jobId: 'export', jobName: 'export', state, startedAt: 1, logs: [] }) as unknown as JobRunRecord;

describe('the background runs one caller may have', () => {
  let store: MemoryJobStateStore;
  let limit: BackgroundRunLimit;

  beforeEach(() => {
    store = new MemoryJobStateStore();
    limit = new BackgroundRunLimit(store, 2, (runId) => store.getRun(runId));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await store.dispose();
  });

  const start = async (runId: string, caller = 'alice') => {
    const isTaken = await limit.take(caller, runId);
    if (isTaken) await store.createRun(runOf(runId));
    return isTaken;
  };

  it('are counted for each caller, until they end', async () => {
    expect([await start('a1'), await start('a2'), await start('a3')]).toEqual([true, true, false]);
    expect(await start('b1', 'bob')).toBe(true);

    await store.updateRun('a1', { state: 'completed' });

    expect([await start('a4'), await start('a5')]).toEqual([true, false]);
  });

  it('are no more than the limit when they start at the same time', async () => {
    const started = await Promise.all(Array.from({ length: 12 }, (_, index) => start(`run-${index}`)));

    expect(started.filter(Boolean)).toHaveLength(2);
  });

  it('count a run once that two processes start with one id', async () => {
    expect([await start('nightly'), await limit.take('alice', 'nightly')]).toEqual([true, true]);
    expect(await start('a2')).toBe(true);
  });

  it('count a run that is not stored yet, and no longer one that never was', async () => {
    await limit.take('alice', 'never-stored-1');
    await limit.take('alice', 'never-stored-2');
    expect(await start('a1')).toBe(false);

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);

    expect(await start('a1')).toBe(true);
  });

  it('are still counted two days later, as a job without a timeout runs on', async () => {
    expect([await start('a1'), await start('a2')]).toEqual([true, true]);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 2 * 86_400_000);

    expect(await start('a3')).toBe(false);
  });

  it('need a store that counts', () => {
    const plain = { getRun: async () => null } as unknown as JobStateStore;
    expect(() => new BackgroundRunLimit(plain, 2, async () => null)).toThrow(JobStoreNotSupportedError);
  });
});

describe('who a background run counts for', () => {
  const callerOf = (record: Partial<JobRunRecord>, authInfo?: Record<string, unknown>) =>
    backgroundCallerOf({ ...runOf('run-1'), serverName: 'billing', ...record }, authInfo);

  it('is its owner: subject, issuer and tenant', () => {
    const alice = { ownerSub: 'alice', ownerIss: 'https://idp', ownerTenant: 'acme' };
    const callers = [alice, { ...alice, ownerTenant: 'globex' }, { ...alice, ownerIss: 'https://other' }].map((owner) =>
      callerOf(owner),
    );
    expect(new Set(callers).size).toBe(3);
  });

  it('is everyone without an identity together, whatever their session is', () => {
    expect(callerOf({ sessionId: 'session-1' })).toBe(callerOf({ ownerSub: 'anon:session-2', sessionId: 'session-2' }));
  });

  it('is the trigger that started it', () => {
    const trigger = new WorkflowTriggerPrincipal('webhook', 'nightly');
    const other = new WorkflowTriggerPrincipal('webhook', 'hourly');
    const callers = [trigger, other].map((starter) => callerOf({}, starter.toAuthInfo()));
    expect(new Set([...callers, callerOf({})]).size).toBe(3);
  });

  it.each<[string, Partial<JobRunRecord>, Record<string, unknown> | undefined]>([
    ['a signed-in caller', { ownerSub: 'alice', ownerIss: 'https://idp' }, undefined],
    ['callers without an identity', {}, undefined],
    ['a trigger', {}, new WorkflowTriggerPrincipal('schedule', 'nightly').toAuthInfo()],
  ])('is %s at the server that started it, whichever instance that is', async (_label, record, authInfo) => {
    const store = new MemoryJobStateStore();
    const newInstance = (serverName: string) => {
      const limit = new BackgroundRunLimit(store, 1, (runId) => store.getRun(runId));
      return async (runId: string) => {
        const run = { ...runOf(runId), ...record, serverName };
        const isTaken = await limit.take(backgroundCallerOf(run, authInfo), runId);
        if (isTaken) await store.createRun(run);
        return isTaken;
      };
    };
    const [billing, billingToo, shipping] = ['billing', 'billing', 'shipping'].map(newInstance);

    expect([await billing('b1'), await billingToo('b2'), await shipping('s1'), await shipping('s2')]).toEqual([
      true,
      false,
      true,
      false,
    ]);
    await store.dispose();
  });
});
