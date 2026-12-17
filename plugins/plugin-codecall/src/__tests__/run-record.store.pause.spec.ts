import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ResultHandleStore } from '@frontmcp/plugin-result-handles';
import {
  canonicalJson,
  createStorage,
  mkdtemp,
  rm,
  sha256Hex,
  type NamespacedStorage,
  type StorageConfig,
} from '@frontmcp/utils';

import { CodeCallRunStore, type CodeCallRunCaller, type CodeCallRunInput } from '../runs/run-record.store';
import { sealedHandleOf, storeKeyOf } from '../runs/stored-keys';
import { claimPausedRun } from '../tools/paused-runs';

function callerOf(session: string, subject?: string): CodeCallRunCaller {
  const authInfo = subject === undefined ? {} : { clientId: subject };
  return {
    tryGetContext: () => ({ verifiedSessionId: session, authInfo }),
    auth: { isAnonymous: subject === undefined, user: { sub: subject } },
  };
}

const SCRIPT = "return await callTool('orders.get', { id: 'o1' });";
const alice = callerOf('session-1', 'alice');

function pausedRun(overrides: { script?: string; expiresAt?: string } = {}): CodeCallRunInput {
  return {
    scriptHash: sha256Hex(SCRIPT),
    status: 'paused',
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    reviewDecision: null,
    journal: [],
    pause: {
      id: 'pause-1',
      call: { position: 1, tool: 'orders.get', argumentsHash: 'a'.repeat(64) },
      answer: 'needs_approval',
      expiresAt: overrides.expiresAt ?? new Date(Date.now() + 60_000).toISOString(),
      script: overrides.script ?? SCRIPT,
    },
  };
}

const claimsByStore = new WeakMap<CodeCallRunStore, NamespacedStorage>();

async function storeOn(storage: StorageConfig): Promise<CodeCallRunStore> {
  const records = (await createStorage(storage)).namespace('codecall-runs');
  const claims = records.namespace('claims');
  const store = new CodeCallRunStore(new ResultHandleStore(records, 60), {
    maxRecordBytes: 256 * 1024,
    resume: true,
    claims,
  });
  claimsByStore.set(store, claims);
  return store;
}

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codecall-run-pause-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('paused runs in the run store', () => {
  let store: CodeCallRunStore;

  beforeEach(async () => {
    store = await storeOn({ type: 'memory' });
  });

  afterEach(async () => {
    await store.onShutdown();
  });

  it('reads a paused run for its owner only, while it waits, and only with the script its record names', async () => {
    const runId = (await store.keep(alice, pausedRun())) as string;
    const expired = (await store.keep(
      alice,
      pausedRun({ expiresAt: new Date(Date.now() - 1).toISOString() }),
    )) as string;
    const changed = (await store.keep(alice, pausedRun({ script: `${SCRIPT} ` }))) as string;

    expect(await store.readPaused(runId, alice)).toMatchObject({ runId, pause: { id: 'pause-1' } });
    expect(await store.readPaused(runId, callerOf('session-2', 'alice'))).toBeUndefined();
    expect(await store.readPaused(expired, alice)).toBeUndefined();
    expect(await store.readPaused(changed, alice)).toBeUndefined();
  });

  it('claims a pause once, for its owner', async () => {
    const runId = (await store.keep(alice, pausedRun())) as string;

    const claims = await Promise.all([1, 2, 3].map(() => store.claim(runId, alice, 'pause-1', 60)));

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await store.claim(runId, alice, 'pause-2', 60)).toEqual(expect.any(String));
    expect(await store.claim(runId, callerOf('session-2', 'alice'), 'pause-1', 60)).toEqual(expect.any(String));
  });

  it('does not take a claim a subject made before for the caller whose name is that subject now', async () => {
    const runId = (await store.keep(alice, pausedRun())) as string;
    const handle = sealedHandleOf(storeKeyOf(), 'run', runId);
    // A claim of a user whose subject was the string `principal:alice`, keyed as claims were before
    const earlierClaim = sha256Hex(
      canonicalJson(['codecall-run-claim', handle, 'session-1', 'principal:alice', 'pause-1']),
    );
    await (claimsByStore.get(store) as NamespacedStorage).set(earlierClaim, 'earlier-token');

    expect(await store.claim(runId, alice, 'pause-1', 60)).toEqual(expect.any(String));
  });

  it('releases a claim it may have set when reading it back fails, so the run can be claimed again', async () => {
    const runId = (await store.keep(alice, pausedRun())) as string;
    jest.spyOn(claimsByStore.get(store) as NamespacedStorage, 'get').mockRejectedValueOnce(new Error('storage down'));

    await expect(store.claim(runId, alice, 'pause-1', 60)).rejects.toThrow('storage down');
    expect(await store.claim(runId, alice, 'pause-1', 60)).toEqual(expect.any(String));
  });

  it('releases only the claim its token holds', async () => {
    const runId = (await store.keep(alice, pausedRun())) as string;
    const token = (await store.claim(runId, alice, 'pause-1', 60)) as string;

    await store.release(runId, alice, 'pause-1', 'another-token');
    expect(await store.claim(runId, alice, 'pause-1', 60)).toBeUndefined();
    await store.release(runId, alice, 'pause-1', token);
    expect(await store.claim(runId, alice, 'pause-1', 60)).toEqual(expect.any(String));
  });

  it('keeps a run paused, and its claim released, when marking it resuming fails before it runs', async () => {
    const runId = (await store.keep(alice, pausedRun())) as string;
    const paused = (await store.readPaused(runId, alice)) as NonNullable<
      Awaited<ReturnType<CodeCallRunStore['readPaused']>>
    >;
    const keep = jest.spyOn(store, 'keep').mockRejectedValueOnce(new Error('storage down'));

    await expect(claimPausedRun(store, paused, alice, 1000)).rejects.toThrow('storage down');
    keep.mockRestore();

    expect(await store.readPaused(runId, alice)).toMatchObject({ status: 'paused' });
    await claimPausedRun(store, paused, alice, 1000);
    expect(await store.read(runId, alice)).toMatchObject({ status: 'resuming' });
    await expect(claimPausedRun(store, paused, alice, 1000)).rejects.toThrow('is not paused');
  });

  it('refuses corrected arguments that would not let the pause be kept whole, before claiming it', async () => {
    const records = (await createStorage({ type: 'memory' })).namespace('codecall-runs');
    const small = new CodeCallRunStore(new ResultHandleStore(records, 60), {
      maxRecordBytes: 2048,
      resume: true,
      claims: records.namespace('claims'),
    });
    const runId = (await small.keep(alice, pausedRun())) as string;
    const paused = (await small.readPaused(runId, alice)) as NonNullable<
      Awaited<ReturnType<CodeCallRunStore['readPaused']>>
    >;

    await expect(claimPausedRun(small, paused, alice, 1000, { id: 'o'.repeat(4096) })).rejects.toMatchObject({
      code: 'RUN_CORRECTION_TOO_LARGE',
    });

    expect(await small.readPaused(runId, alice)).toMatchObject({ status: 'paused', pause: { id: 'pause-1' } });
    const { keepPaused } = await claimPausedRun(small, paused, alice, 1000, { id: 'o2' });
    expect(await keepPaused()).toBe(true);
    expect(await small.readPaused(runId, alice)).toMatchObject({ pause: { arguments: { id: 'o2' } } });
    await small.onShutdown();
  });

  it('keeps a paused run for its own TTL', async () => {
    const runId = (await store.keep(alice, pausedRun(), 1)) as string;
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 1500);

    expect(await store.read(runId, alice)).toBeUndefined();
    jest.restoreAllMocks();
  });

  it('fits a run whole only when keep() would keep every journal entry, at the byte where it stops', async () => {
    const entry = {
      position: 1,
      tool: 'orders.get',
      argumentsHash: 'a'.repeat(64),
      outcome: 'success' as const,
      durationMs: 1,
    };
    const run = {
      ...pausedRun(),
      runId: '3f0c6f7e-5d1b-4f43-9a4d-2a7c1b6e8f10',
      journal: [entry, { ...entry, position: 2 }],
    };
    const metadata = {
      ...run,
      owner: { session: 'session-1', caller: 'principal:alice' },
      journal: [],
      omittedEntries: 2,
    };
    const wholeBytes = Buffer.byteLength(JSON.stringify(metadata)) + 2 * (Buffer.byteLength(JSON.stringify(entry)) + 1);
    const storeOf = (maxRecordBytes: number) =>
      new CodeCallRunStore({ newHandle: () => run.runId } as unknown as ResultHandleStore, {
        maxRecordBytes,
        resume: true,
      });

    expect(storeOf(wholeBytes).fitsWhole(alice, run)).toBe(true);
    expect(storeOf(wholeBytes - 1).fitsWhole(alice, run)).toBe(false);
  });

  it('says whether a run fits whole in runs.maxRecordBytes', () => {
    const small = new CodeCallRunStore({ newHandle: () => 'id' } as unknown as ResultHandleStore, {
      maxRecordBytes: 1024,
      resume: true,
    });

    expect(small.fitsWhole(alice, pausedRun())).toBe(true);
    expect(small.fitsWhole(alice, pausedRun({ script: SCRIPT.repeat(30) }))).toBe(false);
  });
});

describe('claims on storage two instances share', () => {
  it('lets only one instance claim a pause', async () => {
    const storage: StorageConfig = { type: 'sqlite', sqlite: { path: join(dir, 'claims.sqlite') } };
    const [first, second] = await Promise.all([storeOn(storage), storeOn(storage)]);
    const runId = (await first.keep(alice, pausedRun())) as string;

    const claims = await Promise.all([
      first.claim(runId, alice, 'pause-1', 60),
      second.claim(runId, alice, 'pause-1', 60),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
    await Promise.all([first.onShutdown(), second.onShutdown()]);
  });
});
