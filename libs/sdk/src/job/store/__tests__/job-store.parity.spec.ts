/**
 * The job stores keep the same contract on every backend: what the memory store does, the SQLite store
 * does too, and the SQLite store keeps it for the next process that opens the file.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createStorage } from '@frontmcp/utils';

import { JobKind, type JobDynamicRecord } from '../../../common/records/job.record';
import { WorkflowKind, type WorkflowDynamicRecord } from '../../../common/records/workflow.record';
import { createJobDefinitionStore } from '../job-definition-store.factory';
import { type JobDefinitionStore } from '../job-definition.interface';
import { createJobStateStore } from '../job-state-store.factory';
import { type JobRunRecord, type JobStateStore } from '../job-state.interface';
import { RedisJobStateStore, type RedisStateStoreLike } from '../redis-job-state.store';
import { StorageJobStateStore } from '../storage-job-state.store';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-job-store-'));
  dbPath = path.join(dir, 'jobs.sqlite');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(runId: string, overrides: Partial<JobRunRecord> = {}): JobRunRecord {
  return {
    runId,
    jobId: 'report',
    jobName: 'report',
    sessionId: 'session-1',
    state: 'pending',
    input: { day: 'monday' },
    startedAt: 1_000,
    attempt: 1,
    maxAttempts: 1,
    logs: [],
    background: true,
    ...overrides,
  };
}

/** The Redis commands the Redis job state store sends, kept in Maps. Its key patterns end in `*`. */
function fakeRedis(): RedisStateStoreLike {
  const values = new Map<string, string>();
  const expiries = new Map<string, number>();
  function live(key: string): string | undefined {
    const expiry = expiries.get(key);
    if (expiry !== undefined && expiry <= Date.now()) {
      values.delete(key);
      expiries.delete(key);
    }
    return values.get(key);
  }
  const sets = new Map<string, Set<string>>();
  function setOf(key: string): Set<string> {
    let set = sets.get(key);
    if (!set) {
      set = new Set();
      sets.set(key, set);
    }
    return set;
  }
  return {
    get: async (key) => live(key) ?? null,
    set: async (key, value, ...args) => {
      if (args.includes('NX') && live(key) !== undefined) return null;
      const ex = args.indexOf('EX');
      if (ex >= 0) expiries.set(key, Date.now() + Number(args[ex + 1]) * 1000);
      else expiries.delete(key);
      values.set(key, value);
      return 'OK';
    },
    del: async (key) => (values.delete(String(key)) ? 1 : 0),
    expire: async (key, seconds) => {
      if (live(key) === undefined) return 0;
      expiries.set(key, Date.now() + seconds * 1000);
      return 1;
    },
    sadd: async (key, ...members) => {
      members.forEach((member) => setOf(key).add(member));
      return members.length;
    },
    srem: async (key, ...members) => members.filter((member) => setOf(key).delete(member)).length,
    smembers: async (key) => [...setOf(key)],
    // The one script the store runs: swap a lease list while it holds the expected value
    eval: async (_script, _keys, key, expected, next, ttlSeconds) => {
      if ((live(String(key)) ?? '') !== expected) return 0;
      values.set(String(key), String(next));
      expiries.set(String(key), Date.now() + Number(ttlSeconds) * 1000);
      return 1;
    },
    scan: async (_cursor, _match, pattern) => [
      '0',
      [...values.keys()].filter((key) => key.startsWith(String(pattern).replace(/\*$/, ''))),
    ],
  };
}

const stateBackends: Array<[string, () => Promise<JobStateStore>]> = [
  ['memory', async () => (await createJobStateStore({})).store],
  ['sqlite', async () => (await createJobStateStore({ sqlite: { path: dbPath } })).store],
  ['redis', async () => new RedisJobStateStore(fakeRedis(), undefined)],
];

describe.each(stateBackends)('%s job state store', (_backend, open) => {
  let store: JobStateStore;

  beforeEach(async () => {
    store = await open();
  });

  afterEach(async () => {
    await store.dispose();
  });

  it('reads back a run it created, at revision 1', async () => {
    await store.createRun(run('r1'));

    expect(await store.getRun('r1')).toEqual(
      expect.objectContaining({ runId: 'r1', state: 'pending', input: { day: 'monday' }, revision: 1 }),
    );
  });

  it('answers null for an unknown run', async () => {
    expect(await store.getRun('missing')).toBeNull();
  });

  it('merges an update, bumps the revision and stamps updatedAt', async () => {
    await store.createRun(run('r1'));
    const before = await store.getRun('r1');

    await store.updateRun('r1', { state: 'running', progress: { progress: 2, total: 5, message: 'two' } });

    const after = await store.getRun('r1');
    expect(after).toEqual(
      expect.objectContaining({ state: 'running', progress: { progress: 2, total: 5, message: 'two' }, revision: 2 }),
    );
    expect(after?.updatedAt).toBeGreaterThanOrEqual(before?.updatedAt ?? 0);
  });

  it('keeps the run id when an update names another', async () => {
    await store.createRun(run('r1'));

    await store.updateRun('r1', { runId: 'r2', state: 'running' });

    expect((await store.getRun('r1'))?.runId).toBe('r1');
    expect(await store.getRun('r2')).toBeNull();
  });

  it('ignores an update of an unknown run', async () => {
    await store.updateRun('missing', { state: 'running' });

    expect(await store.getRun('missing')).toBeNull();
  });

  it('lists runs newest first, filtered by job, session and state, up to a limit', async () => {
    await store.createRun(run('old', { startedAt: 1_000 }));
    await store.createRun(run('new', { startedAt: 3_000, state: 'running' }));
    await store.createRun(run('other', { startedAt: 2_000, jobId: 'export', sessionId: 'session-2' }));

    expect((await store.listRuns()).map((r) => r.runId)).toEqual(['new', 'other', 'old']);
    expect((await store.listRuns({ jobId: 'report' })).map((r) => r.runId)).toEqual(['new', 'old']);
    expect((await store.listRuns({ sessionId: 'session-2' })).map((r) => r.runId)).toEqual(['other']);
    expect((await store.listRuns({ state: 'running' })).map((r) => r.runId)).toEqual(['new']);
    expect((await store.listRuns({ limit: 1 })).map((r) => r.runId)).toEqual(['new']);
  });

  it('removes the runs started before a cutoff', async () => {
    await store.createRun(run('old', { startedAt: Date.now() - 60_000 }));
    await store.createRun(run('fresh', { startedAt: Date.now() }));

    expect(await store.cleanup(30_000)).toBe(1);
    expect((await store.listRuns()).map((r) => r.runId)).toEqual(['fresh']);
  });

  it('records a cancel request any process can read', async () => {
    await store.createRun(run('r1'));

    expect(await store.isCancelRequested?.('r1')).toBe(false);
    await store.requestCancel?.('r1');
    expect(await store.isCancelRequested?.('r1')).toBe(true);
    expect(await store.isCancelRequested?.('r2')).toBe(false);
  });

  it('keeps a runner alive while its heartbeat lasts, and reads it as gone once the TTL lapses', async () => {
    expect(await store.isRunnerAlive?.('runner-1')).toBe(false);
    await store.touchRunner?.('runner-1', 1);

    expect(await store.isRunnerAlive?.('runner-1')).toBe(true);
    expect(await store.isRunnerAlive?.('runner-2')).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await store.isRunnerAlive?.('runner-1')).toBe(false);
  });

  it('swaps a lease list only from the value it holds, one swap from none at a time, and ends it at its TTL', async () => {
    expect(await store.readLeases?.('admission:box')).toBe('');
    expect(await store.swapLeases?.('admission:box', 'stale', 'mine', 30)).toBe(false);
    const fromNone = await Promise.all([
      store.swapLeases?.('admission:box', '', 'mine', 1),
      store.swapLeases?.('admission:box', '', 'theirs', 1),
    ]);
    expect(fromNone.filter(Boolean)).toHaveLength(1);
    const first = await store.readLeases?.('admission:box');
    expect(['mine', 'theirs']).toContain(first);
    expect(await store.readLeases?.('admission:elsewhere')).toBe('');

    expect(await store.swapLeases?.('admission:box', first ?? '', 'ours', 1)).toBe(true);
    expect(await store.swapLeases?.('admission:box', first ?? '', 'late', 30)).toBe(false);
    expect(await store.readLeases?.('admission:box')).toBe('ours');

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await store.readLeases?.('admission:box')).toBe('');
    expect(await store.swapLeases?.('admission:box', 'ours', 'late', 30)).toBe(false);
    expect(await store.swapLeases?.('admission:box', '', 'next', 30)).toBe(true);
  });

  it('writes to a run only while it is unfinished', async () => {
    await store.createRun(run('r1'));

    expect(await store.updateUnfinishedRun?.('r1', { state: 'running' })).toBe(true);
    expect(await store.updateUnfinishedRun?.('r1', { state: 'cancelled' })).toBe(true);
    expect(await store.updateUnfinishedRun?.('r1', { state: 'completed', result: { late: true } })).toBe(false);
    expect(await store.getRun('r1')).toEqual(expect.objectContaining({ state: 'cancelled', revision: 3 }));
    expect(await store.updateUnfinishedRun?.('unknown', { state: 'completed' })).toBe(false);
  });

  it('lets one caller claim a run', async () => {
    await store.createRun(run('r1'));

    expect(await store.claimRun?.('r1')).toBe(true);
    expect(await store.claimRun?.('r1')).toBe(false);
    expect(await store.claimRun?.('r2')).toBe(true);
  });

  it('creates a run once when two callers create it at once, and never over a stored one', async () => {
    const created = await Promise.all([
      store.createRunIfAbsent?.(run('r1')),
      store.createRunIfAbsent?.(run('r1', { input: { day: 'tuesday' } })),
    ]);
    await store.createRun(run('r2'));

    expect(created.filter(Boolean)).toHaveLength(1);
    expect(await store.createRunIfAbsent?.(run('r2', { state: 'running' }))).toBe(false);
    expect((await store.getRun('r2'))?.state).toBe('pending');
    expect(await store.listRuns({ jobId: 'report' })).toHaveLength(2);
  });
});

describe('redis job state store indexes', () => {
  it('drops the ids of expired runs from a job or session index when it lists them', async () => {
    const client = fakeRedis();
    const store = new RedisJobStateStore(client, undefined);
    await store.createRun(run('expired'));
    await store.createRun(run('live', { startedAt: 2_000 }));
    // Redis expires the run's key, not its id in the index sets
    await client.del('mcp:jobs:run:expired');

    expect((await store.listRuns({ jobId: 'report' })).map((r) => r.runId)).toEqual(['live']);
    expect(await client.smembers('mcp:jobs:idx:jobId:report')).toEqual(['live']);
    expect((await store.listRuns({ sessionId: 'session-1' })).map((r) => r.runId)).toEqual(['live']);
    expect(await client.smembers('mcp:jobs:idx:sessionId:session-1')).toEqual(['live']);
  });

  it('reads an index an earlier release wrote, with the same keys', async () => {
    const client = fakeRedis();
    const store = new RedisJobStateStore(client, undefined);
    await client.set('mcp:jobs:run:earlier', JSON.stringify(run('earlier')), 'EX', 60);
    await client.sadd('mcp:jobs:idx:jobId:report', 'earlier', 'gone');

    expect((await store.listRuns({ jobId: 'report' })).map((r) => r.runId)).toEqual(['earlier']);
    expect(await client.smembers('mcp:jobs:idx:jobId:report')).toEqual(['earlier']);
  });
});

describe('sqlite job state store across processes', () => {
  it('lets one of two stores on the file create a run, and keeps its claim out of what they read', async () => {
    const first = (await createJobStateStore({ sqlite: { path: dbPath } })).store;
    const second = (await createJobStateStore({ sqlite: { path: dbPath } })).store;

    const created = await Promise.all([first.createRunIfAbsent?.(run('r1')), second.createRunIfAbsent?.(run('r1'))]);

    expect(created.filter(Boolean)).toHaveLength(1);
    expect(await second.getRun('r1')).not.toHaveProperty('createClaim');
    expect((await first.listRuns())[0]).not.toHaveProperty('createClaim');
    await first.dispose();
    await second.dispose();
  });

  it('leaves a run creatable after a create that failed to write it', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    const store = new StorageJobStateStore(storage);
    const set = storage.set.bind(storage);
    jest.spyOn(storage, 'set').mockImplementationOnce(async () => {
      throw new Error('disk full');
    });

    await expect(store.createRunIfAbsent(run('r1'))).rejects.toThrow('disk full');
    jest.spyOn(storage, 'set').mockImplementation(set);

    expect(await store.createRunIfAbsent(run('r1'))).toBe(true);
    await store.dispose();
  });

  it('keeps runs and cancel requests for the next store that opens the file', async () => {
    const first = (await createJobStateStore({ sqlite: { path: dbPath } })).store;
    await first.createRun(run('r1'));
    await first.updateRun('r1', { state: 'running' });
    await first.requestCancel?.('r1');
    await first.touchRunner?.('runner-1', 60);
    await first.claimRun?.('r1');
    await first.dispose();

    const second = (await createJobStateStore({ sqlite: { path: dbPath } })).store;
    expect(await second.getRun('r1')).toEqual(expect.objectContaining({ state: 'running', revision: 2 }));
    expect(await second.isCancelRequested?.('r1')).toBe(true);
    expect(await second.isRunnerAlive?.('runner-1')).toBe(true);
    expect(await second.claimRun?.('r1')).toBe(false);
    await second.dispose();
  });

  it('shares the file with other stores under its own key prefix', async () => {
    const reports = (await createJobStateStore({ sqlite: { path: dbPath }, keyPrefix: 'reports:' })).store;
    const exports = (await createJobStateStore({ sqlite: { path: dbPath }, keyPrefix: 'exports:' })).store;
    await reports.createRun(run('r1'));

    expect(await exports.getRun('r1')).toBeNull();
    expect(await exports.listRuns()).toEqual([]);
    await reports.dispose();
    await exports.dispose();
  });
});

function jobDefinition(id: string): JobDynamicRecord {
  return {
    kind: JobKind.DYNAMIC,
    provide: id,
    metadata: { name: id, inputSchema: {}, outputSchema: {} },
    script: 'return {}',
    registeredAt: 1_000,
  };
}

function workflowDefinition(id: string): WorkflowDynamicRecord {
  return {
    kind: WorkflowKind.DYNAMIC,
    provide: id,
    metadata: { name: id, steps: [{ id: 'one', jobName: 'report' }] },
    registeredAt: 1_000,
  };
}

const definitionBackends: Array<[string, () => Promise<JobDefinitionStore>]> = [
  ['memory', async () => (await createJobDefinitionStore({})).store],
  ['sqlite', async () => (await createJobDefinitionStore({ sqlite: { path: dbPath } })).store],
];

describe.each(definitionBackends)('%s job definition store', (_backend, open) => {
  let store: JobDefinitionStore;

  beforeEach(async () => {
    store = await open();
  });

  afterEach(async () => {
    await store.dispose();
  });

  it('saves, lists, reads and removes job definitions', async () => {
    await store.saveDefinition(jobDefinition('a'));
    await store.saveDefinition(jobDefinition('b'));

    expect((await store.listDefinitions()).map((d) => d.provide).sort()).toEqual(['a', 'b']);
    expect(await store.getDefinition('a')).toEqual(jobDefinition('a'));
    expect(await store.removeDefinition('a')).toBe(true);
    expect(await store.removeDefinition('a')).toBe(false);
    expect(await store.getDefinition('a')).toBeNull();
  });

  it('saves, lists, reads and removes workflow definitions apart from job definitions', async () => {
    await store.saveDefinition(jobDefinition('a'));
    await store.saveWorkflowDefinition(workflowDefinition('a'));

    expect(await store.listWorkflowDefinitions()).toEqual([workflowDefinition('a')]);
    expect(await store.getWorkflowDefinition('a')).toEqual(workflowDefinition('a'));
    expect(await store.removeWorkflowDefinition('a')).toBe(true);
    expect(await store.removeWorkflowDefinition('a')).toBe(false);
    expect(await store.getWorkflowDefinition('a')).toBeNull();
    expect(await store.getDefinition('a')).toEqual(jobDefinition('a'));
  });
});

describe('sqlite job definition store across processes', () => {
  it('keeps definitions for the next store that opens the file', async () => {
    const first = (await createJobDefinitionStore({ sqlite: { path: dbPath } })).store;
    await first.saveDefinition(jobDefinition('a'));
    await first.dispose();

    const second = (await createJobDefinitionStore({ sqlite: { path: dbPath } })).store;
    expect(await second.listDefinitions()).toEqual([jobDefinition('a')]);
    await second.dispose();
  });
});

describe('job store factories with SQLite', () => {
  it('reports the sqlite type', async () => {
    const state = await createJobStateStore({ sqlite: { path: dbPath } });
    const definitions = await createJobDefinitionStore({ sqlite: { path: dbPath } });

    expect(state.type).toBe('sqlite');
    expect(definitions.type).toBe('sqlite');
    await state.store.dispose();
    await definitions.store.dispose();
  });

  it('fails instead of falling back to memory when the sqlite options are invalid', async () => {
    await expect(createJobStateStore({ sqlite: { path: '' } })).rejects.toThrow(/sqlite\.path/);
    await expect(createJobDefinitionStore({ sqlite: { path: '' } })).rejects.toThrow(/sqlite\.path/);
  });
});
