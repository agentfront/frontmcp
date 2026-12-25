/**
 * The pause of a run a client signal stopped, and the link from a request to it: the first call that failed with a
 * signal is the paused one, every other call it stopped runs again on the retry (never replayed as a cached failure),
 * the calls that completed are kept with their results, and a run with an unsettled or unreplayable call does not
 * pause. A link names the run for its owner only, and a continuation is read only in its exact shape.
 */
import { ResultHandleStore } from '@frontmcp/plugin-result-handles';
import { createStorage, sha256Hex } from '@frontmcp/utils';

import { continuationOf, requestKeyOf } from '../runs/run-continuation';
import { argumentsHashOf, RunJournal } from '../runs/run-journal';
import { clientPausedRunOf, clientPendingCallOf, continuationAt } from '../runs/run-pause';
import { CodeCallRunStore, type CodeCallRunCaller, type CodeCallRunInput } from '../runs/run-record.store';
import { RunReplay } from '../runs/run-replay';

const LIMITS = { waitSeconds: 60, lifetimeSeconds: 60 };
const SCRIPT = { script: "return await parallel([1, 2], (id) => callTool('orders.get', { id }));" };
const SIGNAL = { code: 'INPUT_REQUIRED', message: 'Additional input required' };

function journalWithReplay(): RunJournal {
  const replay = new RunReplay();
  replay.appliedByRuntime(true);
  return new RunJournal({ keepResults: true, replay });
}

function runOf(): CodeCallRunInput {
  const now = new Date().toISOString();
  return {
    scriptHash: sha256Hex(SCRIPT.script),
    status: 'tool_error',
    startedAt: now,
    endedAt: now,
    reviewDecision: null,
    journal: [],
  };
}

describe('clientPendingCallOf', () => {
  it('pauses at the first call that failed with a signal, and keeps the calls that completed with their results', () => {
    const journal = journalWithReplay();
    journal.begin('orders.refund', { id: 'o1' }, 0).succeed({ refunded: 5 });
    journal.begin('deploy.confirm', {}, 1).fail(SIGNAL);
    journal.markMoot(2);

    const paused = clientPausedRunOf(runOf(), journal, { positions: [2], code: 'INPUT_REQUIRED' }, SCRIPT, LIMITS);

    expect(paused?.run).toMatchObject({
      status: 'paused',
      journal: [{ position: 1, tool: 'orders.refund', outcome: 'success', result: { refunded: 5 } }],
      pause: {
        call: { position: 2, tool: 'deploy.confirm' },
        answer: 'tool_error',
        client: { code: 'INPUT_REQUIRED' },
      },
    });
    expect(paused?.run.journal).toHaveLength(1);
  });

  it('runs every other call the signals stopped again: two calls that asked at once are never replayed as failures', () => {
    const journal = journalWithReplay();
    journal.begin('pick.size', {}, 1).fail(SIGNAL);
    journal.begin('pick.color', {}, 0).fail(SIGNAL);
    journal.begin('orders.get', {}, 2).succeed({ id: 'o3' });
    journal.markMoot(1);
    journal.markMoot(2);

    const paused = clientPausedRunOf(runOf(), journal, { positions: [2, 1], code: 'INPUT_REQUIRED' }, SCRIPT, LIMITS);

    expect(paused?.run.pause?.call).toMatchObject({ position: 1, tool: 'pick.color' });
    expect(paused?.run.journal.map((entry) => entry.tool)).toEqual(['orders.get']);
  });

  it('does not pause while a call of the run is unfinished, or when a call before the stop cannot be replayed', () => {
    const unfinished = journalWithReplay();
    unfinished.begin('orders.refund', {}, 0);
    unfinished.begin('deploy.confirm', {}, 1).fail(SIGNAL);
    unfinished.close();
    expect(clientPendingCallOf(unfinished, [2])).toBeUndefined();

    const dropped = new RunJournal({ keepResults: true, maxResultBytes: 4, replay: new RunReplay() });
    dropped.replay?.appliedByRuntime(true);
    dropped.begin('orders.refund', {}, 0).succeed({ refunded: 'more bytes than it keeps' });
    dropped.begin('deploy.confirm', {}, 1).fail(SIGNAL);
    expect(clientPendingCallOf(dropped, [2])).toBeUndefined();
  });

  it('does not pause without a call that failed with the signal', () => {
    const journal = journalWithReplay();
    journal.begin('orders.get', {}, 0).succeed({});
    expect(clientPendingCallOf(journal, [])).toBeUndefined();
    expect(clientPendingCallOf(journal, [7])).toBeUndefined();
  });

  it('does not pause past the run lifetime', () => {
    const journal = journalWithReplay();
    journal.begin('deploy.confirm', {}, 0).fail(SIGNAL);
    const run = { ...runOf(), startedAt: new Date(Date.now() - 120_000).toISOString() };

    expect(clientPausedRunOf(run, journal, { positions: [1], code: 'INPUT_REQUIRED' }, SCRIPT, LIMITS)).toBeUndefined();
  });
});

describe('continuationOf', () => {
  const runId = '0e9c6920-36c8-41b3-8448-16693eff1e7d';
  const pauseId = '8d1f3c55-8f3f-4f8a-9a55-2b6f0f4f2f0a';

  it('reads a run id, with a pause id when it has one', () => {
    expect(continuationOf(JSON.stringify({ runId, pauseId }))).toEqual({ runId, pauseId });
    expect(continuationOf(JSON.stringify({ runId }))).toEqual({ runId });
  });

  it('reads what the retry of a run paused with corrected arguments carries of them, as a hash', () => {
    const call = { position: 1, tool: 'orders.refund', argumentsHash: argumentsHashOf({}) };
    const pause = { id: pauseId, call, answer: 'tool_error' as const, expiresAt: '2030-01-01T00:00:00Z', ...SCRIPT };
    const asked = continuationAt(runId, { ...pause, arguments: { id: 'o1' } });

    expect(continuationOf(JSON.stringify(asked))).toEqual({
      runId,
      pauseId,
      argumentsHash: argumentsHashOf({ id: 'o1' }),
    });
    expect(continuationAt(runId, pause)).toEqual({ runId, pauseId });
    expect(continuationOf(JSON.stringify({ runId, pauseId, argumentsHash: 7 }))).toEqual({ runId, pauseId });
  });

  it('reads the mark of a run that ended, only without a pause id', () => {
    expect(continuationOf(JSON.stringify({ runId, ended: true }))).toEqual({ runId, ended: true });
    expect(continuationOf(JSON.stringify({ runId, pauseId, ended: true }))).toBeUndefined();
    expect(continuationOf(JSON.stringify({ runId, ended: 'yes' }))).toBeUndefined();
  });

  it('reads nothing that is not a continuation', () => {
    for (const text of [
      undefined,
      '',
      'nope',
      '[]',
      '{}',
      JSON.stringify({ runId: 'r1' }),
      JSON.stringify({ runId, pauseId: 7 }),
    ]) {
      expect(continuationOf(text)).toBeUndefined();
    }
  });
});

describe('CodeCallRunStore links', () => {
  function callerOf(session: string, subject?: string): CodeCallRunCaller {
    return {
      tryGetContext: () => ({ verifiedSessionId: session }),
      auth: { isAnonymous: subject === undefined, user: { sub: subject } },
    };
  }

  async function store(): Promise<CodeCallRunStore> {
    const records = (await createStorage({ type: 'memory' })).namespace('codecall-runs');
    return new CodeCallRunStore(new ResultHandleStore(records, 60), {
      maxRecordBytes: 256 * 1024,
      resume: true,
      claims: records.namespace('claims'),
      links: records.namespace('links'),
      secret: 'links-spec-secret',
    });
  }

  const continuation = {
    runId: '0e9c6920-36c8-41b3-8448-16693eff1e7d',
    pauseId: '8d1f3c55-8f3f-4f8a-9a55-2b6f0f4f2f0a',
  };
  const request = requestKeyOf('codecall.execute', { script: SCRIPT.script });

  it("links a request to its owner's pause, and to nobody else's request or owner", async () => {
    const runs = await store();
    const ada = callerOf('session-1', 'ada');
    await runs.link(ada, request, continuation, 60);

    expect(await runs.linked(ada, request)).toEqual(continuation);
    expect(await runs.linked(callerOf('session-2', 'bob'), request)).toBeUndefined();
    expect(await runs.linked(ada, requestKeyOf('codecall.execute', { script: `${SCRIPT.script} ` }))).toBeUndefined();
  });

  it('unlinks only the pause it names, so a link to a newer pause stays', async () => {
    const runs = await store();
    const ada = callerOf('session-1', 'ada');
    const newer = { ...continuation, pauseId: '9d1f3c55-8f3f-4f8a-9a55-2b6f0f4f2f0a' };
    await runs.link(ada, request, newer, 60);

    await runs.unlink(ada, request, continuation);
    expect(await runs.linked(ada, request)).toEqual(newer);
    await runs.unlink(ada, request, newer);
    expect(await runs.linked(ada, request)).toBeUndefined();
  });
});
