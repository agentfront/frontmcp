/**
 * The cleanup an orphaned run owes is marked in the job store (`cleanupPending`) with the run's end, and the mark is
 * removed when the cleanup ends: a server that reconciles after a crash during the cleanup runs it, once.
 */
import 'reflect-metadata';

import { spawnSync } from 'child_process';
import * as os from 'os';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { JobExecutionManager } from '../execution/job-execution.manager';
import { fakeRedis } from '../store/__tests__/fake-redis';
import { type JobRunnerInfo, type JobRunRecord, type JobStateStore } from '../store/job-state.interface';
import { MemoryJobStateStore } from '../store/memory-job-state.store';
import { RedisJobStateStore } from '../store/redis-job-state.store';

const events: string[] = [];
let openGate: () => void = () => undefined;
let gate: Promise<void> = Promise.resolve();

@Job({
  name: 'owes_cleanup',
  inputSchema: { tag: z.string() },
  outputSchema: {},
  timeout: 0,
  cleanup: {
    run: async (job, reason) => {
      const { tag } = job.input as { tag: string };
      events.push(`${tag}:start:${reason}`);
      await gate;
      events.push(`${tag}:end:${reason}`);
    },
    timeoutMs: 10_000,
  },
})
class OwesCleanupJob extends JobContext {
  async execute(_input: { tag: string }): Promise<Record<string, never>> {
    return {};
  }
}

@App({ id: 'cleanup-pending', name: 'Cleanup pending', jobs: [OwesCleanupJob] })
class CleanupPendingApp {}

function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

function goneRunner(id: string): JobRunnerInfo {
  return { kind: 'inline', id, pid: deadPid(), hostname: os.hostname() };
}

function orphan(runId: string, overrides: Partial<JobRunRecord> = {}): JobRunRecord {
  return {
    runId,
    jobId: 'owes_cleanup',
    jobName: 'owes_cleanup',
    state: 'running',
    input: { tag: runId },
    startedAt: Date.now(),
    attempt: 1,
    maxAttempts: 1,
    logs: [],
    background: true,
    runner: goneRunner(`runner-${runId}`),
    ...overrides,
  };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const stores: Array<[string, () => JobStateStore]> = [
  ['memory', () => new MemoryJobStateStore()],
  ['redis', () => new RedisJobStateStore(fakeRedis(), undefined)],
];

describe.each(stores)('the cleanup an orphaned run owes, on the %s store', (_name, openStore) => {
  let server: DirectMcpServer;
  let store: JobStateStore;
  const managers: JobExecutionManager[] = [];

  function managerOn(): JobExecutionManager {
    const scope = (server as unknown as { scope: Scope }).scope;
    const manager = new JobExecutionManager(store, scope.logger, undefined, undefined, {
      findJob: (name) => scope.jobs?.findByName(name),
    });
    managers.push(manager);
    return manager;
  }

  beforeEach(async () => {
    events.length = 0;
    gate = Promise.resolve();
    store = openStore();
    server = await FrontMcpInstance.createDirect({
      info: { name: 'cleanup-pending', version: '1.0.0' },
      apps: [CleanupPendingApp],
      logging: { level: LogLevel.Off },
      jobs: { enabled: true },
    });
  });

  afterEach(async () => {
    openGate();
    for (const manager of managers.splice(0)) await manager.dispose();
    await server.dispose();
  });

  it('marks the run with its end while the cleanup runs, and removes the mark when the cleanup ends', async () => {
    gate = new Promise((resolve) => (openGate = resolve));
    await store.createRun(orphan('r1'));
    const manager = managerOn();

    const reconciled = manager.reconcile();
    await waitFor(() => events.includes('r1:start:interrupt'), 'the cleanup to start');

    expect(await store.getRun('r1')).toEqual(
      expect.objectContaining({
        state: 'interrupted',
        cleanupPending: { runner: expect.objectContaining({ pid: process.pid }), since: expect.any(Number) },
      }),
    );
    openGate();
    await reconciled;
    expect((await store.getRun('r1'))?.cleanupPending).toBeUndefined();
    expect(events).toEqual(['r1:start:interrupt', 'r1:end:interrupt']);
  });

  it('runs a cleanup a crashed process left owed exactly once, however many servers reconcile', async () => {
    const crashed = goneRunner('crashed');
    await store.createRun(
      orphan('r2', { state: 'interrupted', cleanupPending: { runner: crashed, since: Date.now() } }),
    );

    await Promise.all([managerOn().reconcile(), managerOn().reconcile(), managerOn().reconcile()]);
    await managerOn().reconcile();

    expect(events).toEqual(['r2:start:interrupt', 'r2:end:interrupt']);
    expect(await store.getRun('r2')).toEqual(expect.objectContaining({ state: 'interrupted' }));
    expect((await store.getRun('r2'))?.cleanupPending).toBeUndefined();
  });

  it('runs an owed cleanup of a cancelled run as a cancel', async () => {
    const crashed = goneRunner('crashed');
    await store.createRun(orphan('r3', { state: 'cancelled', cleanupPending: { runner: crashed, since: Date.now() } }));

    await managerOn().reconcile();

    expect(events).toEqual(['r3:start:cancel', 'r3:end:cancel']);
  });

  it('takes the cleanup over again when the process that took it over is gone too', async () => {
    gate = new Promise((resolve) => (openGate = resolve));
    await store.createRun(
      orphan('r4', { state: 'interrupted', cleanupPending: { runner: goneRunner('first'), since: Date.now() } }),
    );
    const second = managerOn();
    const reconciled = second.reconcile();
    await waitFor(() => events.includes('r4:start:interrupt'), 'the second process to start the cleanup');
    const taken = (await store.getRun('r4'))?.cleanupPending;
    expect(taken?.runner.id).not.toBe('first');

    await store.updateRun('r4', {
      cleanupPending: { runner: { ...taken!.runner, pid: deadPid() }, since: taken!.since },
    });
    const third = managerOn().reconcile();
    await waitFor(
      () => events.filter((event) => event === 'r4:start:interrupt').length === 2,
      'the third process to start the cleanup',
    );
    openGate();
    await Promise.all([third, reconciled]);

    expect(events.filter((event) => event === 'r4:start:interrupt')).toHaveLength(2);
  });

  it('leaves alone a cleanup whose process is alive on another host', async () => {
    const elsewhere: JobRunnerInfo = { kind: 'inline', id: 'beating', pid: 1, hostname: 'another-host' };
    await store.touchRunner?.('beating', 60);
    await store.createRun(
      orphan('r5', { state: 'interrupted', cleanupPending: { runner: elsewhere, since: Date.now() } }),
    );

    await managerOn().reconcile();

    expect(events).toEqual([]);
    expect((await store.getRun('r5'))?.cleanupPending).toEqual({ runner: elsewhere, since: expect.any(Number) });
  });

  it('keeps reconciling the other runs when one owed cleanup cannot be taken over', async () => {
    const unreachable: JobRunnerInfo = { kind: 'inline', id: 'unreachable', pid: 1, hostname: 'another-host' };
    const isRunnerAlive = store.isRunnerAlive!.bind(store);
    store.isRunnerAlive = async (runnerId) => {
      if (runnerId === 'unreachable') throw new Error('store unreachable');
      return isRunnerAlive(runnerId);
    };
    await store.createRun(
      orphan('r7', { state: 'interrupted', cleanupPending: { runner: unreachable, since: Date.now() } }),
    );
    await store.createRun(
      orphan('r8', { state: 'interrupted', cleanupPending: { runner: goneRunner('crashed'), since: Date.now() } }),
    );

    await expect(managerOn().reconcile()).resolves.toBeUndefined();

    expect(events).toEqual(['r8:start:interrupt', 'r8:end:interrupt']);
  });

  it('skips an owed cleanup whose mark was removed after the runs were listed', async () => {
    const listed = orphan('r9', {
      state: 'interrupted',
      cleanupPending: { runner: goneRunner('finished'), since: Date.now() },
    });
    await store.createRun(orphan('r9', { state: 'interrupted' }));
    store.listRuns = async () => [listed];

    await managerOn().reconcile();

    expect(events).toEqual([]);
    expect((await store.getRun('r9'))?.cleanupPending).toBeUndefined();
  });

  it('skips an owed cleanup another process took over after the runs were listed', async () => {
    const listed = orphan('r10', {
      state: 'interrupted',
      cleanupPending: { runner: goneRunner('crashed'), since: Date.now() },
    });
    const owner = { runner: { kind: 'inline' as const, id: 'owner', pid: 1, hostname: 'another-host' }, since: 7 };
    await store.touchRunner?.('owner', 60);
    await store.createRun(orphan('r10', { state: 'interrupted', cleanupPending: owner }));
    store.listRuns = async () => [listed];

    await managerOn().reconcile();

    expect(events).toEqual([]);
    expect((await store.getRun('r10'))?.cleanupPending).toEqual(owner);
  });

  it('lets the next server take an owed cleanup over when a takeover stopped before it was recorded', async () => {
    await store.createRun(
      orphan('r11', { state: 'interrupted', cleanupPending: { runner: goneRunner('crashed'), since: Date.now() } }),
    );
    let stops = 1;
    const stop = () => {
      if (stops-- > 0) throw new Error('process stopped');
    };
    const updateRun = store.updateRun.bind(store);
    store.updateRun = async (runId, updates) => {
      if (updates.cleanupPending) stop();
      return updateRun(runId, updates);
    };
    const swapCleanupPending = store.swapCleanupPending?.bind(store);
    if (swapCleanupPending) {
      store.swapCleanupPending = async (...args) => {
        stop();
        return swapCleanupPending(...args);
      };
    }

    await managerOn()
      .reconcile()
      .catch(() => undefined);
    await managerOn().reconcile();

    expect(events).toEqual(['r11:start:interrupt', 'r11:end:interrupt']);
    expect((await store.getRun('r11'))?.cleanupPending).toBeUndefined();
  });

  it('removes the mark of a run whose job no longer has a cleanup', async () => {
    const crashed = goneRunner('crashed');
    await store.createRun(
      orphan('r6', {
        jobName: 'removed_job',
        state: 'interrupted',
        cleanupPending: { runner: crashed, since: Date.now() },
      }),
    );

    await managerOn().reconcile();

    expect(events).toEqual([]);
    expect((await store.getRun('r6'))?.cleanupPending).toBeUndefined();
  });
});
