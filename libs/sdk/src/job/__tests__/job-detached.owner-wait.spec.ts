// A detached run waiting for its WAG owner's check survives a failed run read and stops at once on dispose
import 'reflect-metadata';

import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { type JobEntry, type ScopeEntry } from '../../common';
import { JobExecutionManager } from '../execution/job-execution.manager';
import { type JobRunRecord } from '../store/job-state.interface';
import { MemoryJobStateStore } from '../store/memory-job-state.store';

const runner = { kind: 'detached' as const, id: 'runner-1', pid: 0, hostname: 'spec-host' };

function storedRun(): JobRunRecord {
  return {
    runId: 'run-owner-wait',
    jobId: 'report',
    jobName: 'report',
    ownerSub: 'wag:acme-agents:agent-7',
    ownerIss: 'https://mcp.example',
    ownerWorkload: { entry: 'acme-agents', issuer: 'https://wip.example' },
    state: 'pending',
    input: {},
    startedAt: Date.now(),
    attempt: 1,
    maxAttempts: 1,
    logs: [],
    background: true,
    runner,
  };
}

function managerWith(store: MemoryJobStateStore, isWorkloadOwnerLive: jest.Mock) {
  const scope = {
    auth: { isWorkloadOwnerLive },
    resources: { notifyContentChanged: jest.fn() },
  } as unknown as ScopeEntry;
  const job = { name: 'report', metadata: {} } as unknown as JobEntry;
  return new JobExecutionManager(store, createMockLogger(), undefined, scope, { findJob: () => job });
}

async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await jest.advanceTimersByTimeAsync(0);
  return settled;
}

describe('a detached run waiting for its WAG owner to be checked', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keeps waiting when a read of the run fails during the wait, and ends the run once the entry is refused', async () => {
    const store = new MemoryJobStateStore();
    await store.createRun(storedRun());
    const isWorkloadOwnerLive = jest.fn().mockRejectedValueOnce(new Error('registry down')).mockResolvedValue(false);
    const getRun = jest.spyOn(store, 'getRun');
    const manager = managerWith(store, isWorkloadOwnerLive);

    const running = manager.runDetached('run-owner-wait');
    await jest.advanceTimersByTimeAsync(0);
    getRun.mockRejectedValueOnce(new Error('store down'));
    await jest.advanceTimersByTimeAsync(1_000);
    await jest.advanceTimersByTimeAsync(2_000);

    await expect(running).resolves.toBeUndefined();
    expect(isWorkloadOwnerLive).toHaveBeenCalledTimes(2);
    await expect(store.getRun('run-owner-wait')).resolves.toMatchObject({
      state: 'failed',
      error: { name: 'WorkloadEntryDisabledError' },
    });
  });

  it('stops waiting at once when the manager is disposed during a check that then fails', async () => {
    const store = new MemoryJobStateStore();
    await store.createRun(storedRun());
    let failCheck: (error: Error) => void = () => undefined;
    const isWorkloadOwnerLive = jest.fn(() => new Promise<boolean>((_resolve, reject) => (failCheck = reject)));
    const manager = managerWith(store, isWorkloadOwnerLive);

    const running = manager.runDetached('run-owner-wait');
    await jest.advanceTimersByTimeAsync(0);
    await manager.dispose();
    failCheck(new Error('registry down'));

    expect(await isSettled(running)).toBe(true);
    await expect(store.getRun('run-owner-wait')).resolves.toMatchObject({ state: 'pending' });
  });
});
