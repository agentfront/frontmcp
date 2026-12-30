import type { PreReviewInput, ReviewDecision } from '@enclave-vm/core/worker';

import { createToolCallError, TOOL_CALL_ERROR_CODES, type ToolCallErrorCode } from '../errors';
import { markRefusedBeforeTool } from '../runs/call-stage';
import { argumentsHashOf, RunJournal } from '../runs/run-journal';
import {
  correctedCallNotRunOf,
  correctedPauseOf,
  pausableSoFar,
  pausedRunOf,
  pendingCallOf,
  resumeSourceOf,
  retrySourceOf,
  sentForCallOf,
  unfinishedCallsOf,
} from '../runs/run-pause';
import type { CodeCallRunInput } from '../runs/run-record.store';
import type { CodeCallCallDecision, CodeCallJournalEntry, CodeCallRunPause } from '../runs/run-record.types';
import {
  callOrReplay,
  journaledReviewHooks,
  RunReplay,
  type RunReplaySource,
  type RunReplayToolLimits,
} from '../runs/run-replay';

const APPROVAL: CodeCallCallDecision = { decision: 'needs_approval', reason: 'destructive' };
const DENIAL: CodeCallCallDecision = { decision: 'denied', reason: 'not now' };
const LIMITS = { waitSeconds: 60, lifetimeSeconds: 60 };

function journalWithReplay(source?: RunReplaySource, toolLimits?: RunReplayToolLimits): RunJournal {
  const replay = new RunReplay(source, toolLimits);
  replay.appliedByRuntime(true);
  return new RunJournal({ keepResults: true, replay });
}

function callInput(callIndex: number, toolName: string, args: unknown = {}): PreReviewInput {
  return { phase: 'call', toolName, args, callIndex } as PreReviewInput;
}

describe('pendingCallOf', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('pauses at the one refusal that stopped the run, after a refusal the script caught', () => {
    const journal = journalWithReplay();
    journal.begin('orders.get', {}, 0).succeed({ id: 'o1' });
    journal.refuse('orders.note', {}, 1, DENIAL);
    journal.refuse('orders.void', {}, 2, APPROVAL);

    expect(pendingCallOf('needs_approval', journal)).toMatchObject({ position: 3, tool: 'orders.void' });
  });

  it('pauses at the first of two calls that asked for approval, as in a parallel(), and asks for the other again', () => {
    const journal = journalWithReplay();
    journal.refuse('orders.void', { id: 1 }, 0, APPROVAL);
    journal.refuse('orders.void', { id: 2 }, 1, APPROVAL);

    const pending = pendingCallOf('needs_approval', journal);

    expect(pending).toMatchObject({ position: 1, tool: 'orders.void' });
    expect(resumeSourceOf(journal, pending as CodeCallJournalEntry).journal).toEqual([]);
  });

  it('does not pause when replaying the calls before it could trip the rate limit, compressed into a second', () => {
    const journal = journalWithReplay();
    for (let index = 0; index < 100; index++) {
      journal.replay?.answerOf({ callIndex: index }, 'orders.get', { index });
      journal.begin('orders.get', { index }, index).succeed({});
    }
    journal.replay?.decisionOf(100, 'orders.void', {});
    journal.refuse('orders.void', {}, 100, APPROVAL);

    expect(pendingCallOf('needs_approval', journal)).toBeUndefined();
  });

  it('does not pause when the calls before it took longer than the shortest detector window', () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const journal = journalWithReplay();
    journal.replay?.decisionOf(0, 'orders.list', {});
    journal.begin('orders.list', {}, 0).succeed([]);
    now.mockReturnValue(start + 6000);
    journal.replay?.decisionOf(1, 'mail.send', {});
    journal.refuse('mail.send', {}, 1, APPROVAL);

    expect(pendingCallOf('needs_approval', journal)).toBeUndefined();
    expect(pausableSoFar(journal)).toBe(false);
  });
});

describe('the per-tool limit of a paused run', () => {
  function journalOfCalls(count: number, toolLimits?: RunReplayToolLimits): RunJournal {
    const journal = journalWithReplay(undefined, toolLimits);
    for (let index = 0; index < count; index++) {
      journal.replay?.answerOf({ callIndex: index }, 'orders.get', { index });
      journal.begin('orders.get', { index }, index).succeed({});
    }
    journal.replay?.decisionOf(count, 'orders.void', {});
    journal.refuse('orders.void', {}, count, APPROVAL);
    return journal;
  }

  it('does not pause after more calls to one tool than Enclave allows in its window, unless an override allows them', () => {
    expect(pendingCallOf('needs_approval', journalOfCalls(30))).toMatchObject({ position: 31 });
    expect(pendingCallOf('needs_approval', journalOfCalls(31))).toBeUndefined();
    expect(
      pendingCallOf('needs_approval', journalOfCalls(31, { threshold: 30, overrides: { 'orders.get': 40 } })),
    ).toMatchObject({ position: 32 });
  });
});

describe('retrySourceOf', () => {
  it('replays the attempt up to the approved call when it can pause there', () => {
    const journal = journalWithReplay();
    journal.begin('orders.get', {}, 0).succeed({ id: 'o1' });
    journal.refuse('orders.void', {}, 1, APPROVAL);

    expect(retrySourceOf('needs_approval', journal)?.source?.journal).toEqual([
      expect.objectContaining({ position: 1, result: { id: 'o1' } }),
    ]);
  });

  it('answers a call after the approved one that completed, as in a parallel(), from the record on retry', () => {
    const journal = journalWithReplay();
    journal.refuse('orders.void', {}, 0, APPROVAL);
    journal.begin('mail.send', {}, 1).succeed({ sent: true });

    expect(retrySourceOf('needs_approval', journal)?.source).toMatchObject({
      journal: [expect.objectContaining({ position: 2, result: { sent: true } })],
      pending: { call: { position: 1, tool: 'orders.void' } },
    });
  });

  it('does not run again an attempt with a call still running beside the approved one, which a retry would repeat', () => {
    const journal = journalWithReplay();
    journal.refuse('orders.void', {}, 0, APPROVAL);
    journal.begin('mail.send', {}, 1);

    expect(retrySourceOf('needs_approval', journal)).toBeUndefined();
  });

  it('runs the previous source again when the attempt cannot pause and no call reached its tool live', () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const previous: RunReplaySource = {
      journal: [
        {
          position: 1,
          tool: 'orders.get',
          argumentsHash: argumentsHashOf({}),
          outcome: 'success',
          durationMs: 1,
          result: { id: 'o1' },
        },
      ],
    };
    const journal = journalWithReplay(previous);
    void journal.replay?.answerOf({ callIndex: 0 }, 'orders.get', {});
    journal.begin('orders.get', {}, 0).succeed({ id: 'o1' });
    now.mockReturnValue(start + 6000);
    journal.replay?.decisionOf(1, 'orders.void', {});
    journal.refuse('orders.void', {}, 1, APPROVAL);

    expect(retrySourceOf('needs_approval', journal, previous)).toEqual({ source: previous });
    jest.restoreAllMocks();
  });

  it('answers a call after the approved one whose result was refused once its tool ran, and asks again one refused before', () => {
    const attemptWith = (code: ToolCallErrorCode) => {
      const journal = journalWithReplay();
      journal.refuse('orders.void', {}, 0, APPROVAL);
      journal.begin('orders.export', {}, 1).fail(createToolCallError(code, 'orders.export'));
      return retrySourceOf('needs_approval', journal)?.source?.journal;
    };

    expect(attemptWith(TOOL_CALL_ERROR_CODES.RESULT_TOO_LARGE)).toEqual([
      expect.objectContaining({
        position: 2,
        phase: 'result',
        error: expect.objectContaining({ code: 'RESULT_TOO_LARGE' }),
      }),
    ]);
    expect(attemptWith(TOOL_CALL_ERROR_CODES.RATE_LIMITED)).toEqual([]);
  });
});

describe('the detector window of a paused run', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('starts at the run first operation, not when the runtime started', () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const journal = journalWithReplay();
    now.mockReturnValue(start + 6000);
    journal.replay?.decisionOf(0, 'orders.get', {});
    journal.begin('orders.get', {}, 0).succeed({});
    now.mockReturnValue(start + 6100);
    journal.replay?.decisionOf(1, 'orders.void', {});
    journal.refuse('orders.void', {}, 1, APPROVAL);

    expect(pendingCallOf('needs_approval', journal)).toMatchObject({ position: 2 });
  });
});

describe('arrival times', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps when each call reached the host after the run started, and continues the timeline on resume', () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const first = journalWithReplay();
    now.mockReturnValue(start + 40);
    first.replay?.decisionOf(0, 'orders.get', {});
    first.begin('orders.get', {}, 0).succeed({ id: 'o1' });
    now.mockReturnValue(start + 90);
    first.replay?.decisionOf(1, 'orders.void', {});
    first.refuse('orders.void', {}, 1, APPROVAL);
    const source = resumeSourceOf(first, first.entriesSoFar()[1]);
    expect(source.journal[0].arrivedAtMs).toBe(40);
    expect(source.pending.call.arrivedAtMs).toBe(90);

    now.mockReturnValue(start + 60_000);
    const resumed = journalWithReplay(source);
    resumed.replay?.decisionOf(0, 'orders.get', {});
    now.mockReturnValue(start + 60_010);
    resumed.replay?.decisionOf(1, 'orders.void', {});
    now.mockReturnValue(start + 60_030);
    resumed.replay?.decisionOf(2, 'orders.note', {});

    expect([0, 1, 2].map((callIndex) => resumed.replay?.arrivalOf(callIndex))).toEqual([40, 90, 110]);
  });
});

describe('replaying refusals', () => {
  const source: RunReplaySource = {
    journal: [
      {
        position: 1,
        tool: 'orders.note',
        argumentsHash: argumentsHashOf({}),
        outcome: 'failure',
        phase: 'review',
        durationMs: 0,
        decision: DENIAL,
      },
      {
        position: 2,
        tool: 'orders.void',
        argumentsHash: argumentsHashOf({}),
        outcome: 'failure',
        phase: 'review',
        durationMs: 0,
        decision: APPROVAL,
      },
    ],
  };

  it('answers a refusal the script caught from the record, without asking the hooks, and journals it again', async () => {
    const journal = journalWithReplay(source);
    const pre = jest.fn(async () => ({ decision: 'allow' }) as ReviewDecision);
    const hooks = journaledReviewHooks({ pre }, journal);

    expect(await hooks.pre?.(callInput(0, 'orders.note'))).toEqual(DENIAL);
    expect(pre).not.toHaveBeenCalled();
    expect(journal.entriesSoFar()).toEqual([
      expect.objectContaining({ position: 1, phase: 'review', decision: DENIAL }),
    ]);
  });

  it('never answers a needs_approval from the record: its call ends the run', async () => {
    const journal = journalWithReplay(source);
    const hooks = journaledReviewHooks({ pre: async () => APPROVAL }, journal);

    expect(await hooks.pre?.(callInput(1, 'orders.void'))).toEqual({ decision: 'allow' });
    await expect(journal.replay?.answerOf({ callIndex: 1 }, 'orders.void', {})).rejects.toThrow(
      'call 2 to "orders.void" has no recorded result',
    );
  });
});

describe('the corrected arguments of a pause', () => {
  const pause: CodeCallRunPause = {
    id: 'pause-1',
    call: { position: 2, tool: 'orders.get', argumentsHash: 'a'.repeat(64) },
    answer: 'tool_error',
    expiresAt: new Date(0).toISOString(),
    script: 'return 1;',
  };

  it('are noted for its call, with those the pause had before', () => {
    const kept = { ...pause, arguments: { id: 'o1' } };
    expect(sentForCallOf(kept, { id: 'o1' })).toBe(2);
    expect(sentForCallOf(kept, { id: 'o2' })).toBeUndefined();

    const replaced = correctedPauseOf(kept, { id: 'o2' });

    expect(replaced.arguments).toEqual({ id: 'o2' });
    expect(['o1', 'o2'].map((id) => sentForCallOf(replaced, { id }))).toEqual([2, 2]);
  });

  it('stay noted for the call they were first sent for', () => {
    const later = { ...correctedPauseOf(pause, { id: 'o1' }), call: { ...pause.call, position: 3 } };

    expect(sentForCallOf(correctedPauseOf(later, { id: 'o1' }), { id: 'o1' })).toBe(2);
  });
});

describe('resumeSourceOf', () => {
  it('keeps the corrected arguments of the same paused call, and sets each kind of read', () => {
    const journal = journalWithReplay();
    journal.begin('orders.get', {}, 0).succeed({ id: 'o1' });
    journal.refuse('orders.void', { id: 'o1' }, 1, APPROVAL);
    const pending = journal.entriesSoFar()[1];
    const previous: RunReplaySource = {
      journal: [],
      pending: { call: { position: 2, tool: 'orders.void', argumentsHash: 'x' }, arguments: { id: 'o2' } },
    };

    expect(resumeSourceOf(journal, pending, previous)).toEqual({
      journal: [expect.objectContaining({ position: 1, result: { id: 'o1' } })],
      clock: undefined,
      random: undefined,
      pending: { call: expect.objectContaining({ position: 2 }), arguments: { id: 'o2' } },
    });
    expect(resumeSourceOf(journal, pending).pending).not.toHaveProperty('arguments');
  });
});

describe('unfinishedCallsOf', () => {
  it('names the calls that had not ended, and one on its way to a tool the caller cannot discover by its position', () => {
    const journal = journalWithReplay();
    journal.begin('orders.get', {}, 0).succeed({ id: 'o1' });
    expect(unfinishedCallsOf(journal, () => true)).toBe('');
    journal.begin('orders.note', {}, 1);
    journal.begin('orders.audit', {}, 2);
    journal.begin('orders.audit', {}, 3);
    expect(journal.mayEnterTool(3)).toBe(true);
    const check = 'check the effect of each before you send it again';

    expect(unfinishedCallsOf(journal, (tool) => tool !== 'orders.audit')).toBe(
      'Did not run, as the run ended first: call 2 ("orders.note"), call 3. ' +
        `Still under way when the run ended: call 4 ("orders.audit"); ${check}`,
    );
    expect(unfinishedCallsOf(journal, (tool) => tool !== 'orders.audit', { callsGoOn: true })).toBe(
      `Still under way when the run ended: call 2 ("orders.note"), call 3, call 4 ("orders.audit"); ${check}`,
    );
  });

  it('names a call in review as one that did not run, by its position when its tool is not to be told', () => {
    const journal = journalWithReplay();
    ['orders.note', 'orders.audit', 'orders.note'].forEach((tool, callIndex) => journal.markInReview(callIndex, tool));
    journal.begin('orders.note', {}, 2);
    const maySee = (tool: string) => tool !== 'orders.audit';

    expect(unfinishedCallsOf(journal, maySee)).toBe(
      'Did not run, as the run ended first: calls 1, 3 ("orders.note"), call 2',
    );
    expect(unfinishedCallsOf(journal, maySee, { callsGoOn: true })).toBe(
      'Did not run, as the run ended first: call 1 ("orders.note"), call 2. Still under way when the run ended: ' +
        'call 3 ("orders.note"); check the effect of each before you send it again',
    );
  });
});

describe('correctedCallNotRunOf', () => {
  /** The note for a caller that can discover each tool. */
  const noteFor = (journal: RunJournal, status: Parameters<typeof correctedCallNotRunOf>[1]) =>
    correctedCallNotRunOf(journal, status, () => true);

  /** A run resumed before its second call, with corrected arguments for it: its script made no call yet. */
  function resumedRun(kept: object = { arguments: { id: 'o2', note: 'corrected' } }): RunJournal {
    const first = journalWithReplay();
    first.begin('orders.get', { id: 'o1' }, 0).succeed({ id: 'o1' });
    first.refuse('orders.void', { id: 'o1' }, 1, APPROVAL);
    const source = resumeSourceOf(first, first.entriesSoFar()[1]);
    return journalWithReplay({ ...source, pending: { ...source.pending, ...kept } as RunReplaySource['pending'] });
  }

  /** That run once its first call is answered again. */
  function resumedJournal(kept?: object): RunJournal {
    const journal = resumedRun(kept);
    journal.replay?.decisionOf(0, 'orders.get', { id: 'o1' });
    journal.begin('orders.get', { id: 'o1' }, 0).succeed({ id: 'o1' });
    return journal;
  }

  it('names the call that did not run, and those that ran, without their arguments', () => {
    const journal = resumedJournal();
    journal.refuse('orders.void', { id: 'o1' }, 1, DENIAL);
    journal.begin('orders.note', { id: 'o3' }, 2).succeed({ noted: 1 });

    expect(noteFor(journal, 'tool_error')).toBe(
      'The run is over, and nothing resumes it: call 2 ("orders.void") did not run with the corrected arguments. ' +
        'Already ran: call 1 ("orders.get"), call 3 ("orders.note"); send only the calls that did not run, in a new script',
    );
  });

  it('names every call that ran, however many, each tool once with the positions of its calls', () => {
    const journal = resumedJournal();
    for (let index = 2; index < 15; index++) journal.begin('orders.note', { index }, index).succeed({ noted: index });
    journal.begin('orders.get', { id: 'o9' }, 15).succeed({ id: 'o9' });
    journal.begin('orders.note', { index: 16 }, 16).succeed({ noted: 16 });

    expect(noteFor(journal, 'timeout')).toContain(
      'Already ran: calls 1, 16 ("orders.get"), calls 3-15, 17 ("orders.note"); send only the calls that did not run',
    );
  });

  it('names apart a call still in its tool, and one that had not reached its tool', () => {
    const journal = resumedJournal();
    journal.refuse('orders.void', { id: 'o1' }, 1, DENIAL);
    journal.begin('orders.note', { id: 'o3' }, 2);
    journal.begin('orders.list', {}, 3);
    expect(journal.mayEnterTool(2)).toBe(true);

    expect(noteFor(journal, 'tool_error')).toBe(
      'The run is over, and nothing resumes it: call 2 ("orders.void") did not run with the corrected arguments. ' +
        'Already ran: call 1 ("orders.get"); send only the calls that did not run, in a new script. ' +
        'Did not run, as the run ended first: call 4 ("orders.list"). ' +
        'Still under way when the run ended: call 3 ("orders.note"); check the effect of each before you send it again',
    );
  });

  it('names the corrected call too while it is on the way to its tool, and says nothing once it is in there', () => {
    const journal = resumedJournal();
    journal.begin('orders.void', { id: 'o2', note: 'corrected' }, 1);

    expect(noteFor(journal, 'timeout')).toContain('call 2 ("orders.void") did not run');
    expect(journal.mayEnterTool(1)).toBe(true);
    expect(noteFor(journal, 'timeout')).toBeUndefined();
  });

  it('says that nothing resumes the run when the corrected call used its approval and is not in its tool yet', () => {
    const journal = resumedJournal();
    journal.begin('orders.void', { id: 'o2', note: 'corrected' }, 1);
    journal.markApproved(1);

    expect(noteFor(journal, 'timeout')).toBe(
      'The run is over, and nothing resumes it: call 2 ("orders.void") used its approval and can still run with the ' +
        'corrected arguments. Already ran: call 1 ("orders.get"); send only the calls that did not run, in a new script. ' +
        'Still under way when the run ended: call 2 ("orders.void"); check the effect of each before you send it again',
    );
    expect(journal.mayEnterTool(1)).toBe(true);
    expect(noteFor(journal, 'timeout')).toBeUndefined();
  });

  it('names the values a keep was still writing, each once', () => {
    const journal = resumedJournal();
    journal.refuse('orders.void', { id: 'o1' }, 1, DENIAL);
    journal.begin('codecall:keep', { name: 'total', value: 3 }, 2);
    journal.begin('codecall:keep', { name: 'total', value: 4 }, 3);
    journal.begin('codecall:recall', { name: 'other' }, 4);

    expect(noteFor(journal, 'tool_error')?.split('in a new script')[1]).toBe(
      '. Still being kept when the run ended: "total"; a new script needs another name for it',
    );
  });

  it('says that a value the run kept can expire or be replaced', () => {
    const journal = resumedJournal();
    expect(noteFor(journal, 'tool_error')).not.toContain('recall');
    journal.begin('codecall:keep', { name: 'total', value: 3 }, 2).succeed(undefined);

    expect(noteFor(journal, 'tool_error')).toMatch(
      /\. A value that "kept" names can expire or be replaced: recall\(name\) then gives undefined or the newer value$/,
    );
  });

  it('names it when the script made another call in its place, and the calls that ran as their record has them', async () => {
    const live = jest.fn();
    /** The calls the script makes, in turn, as the tool handler answers them. */
    const noteOf = async (journal: RunJournal, ...calls: Array<[number, string]>) => {
      for (const [callIndex, tool] of calls) {
        const { fail } = journal.begin(tool, { id: 'other' }, callIndex);
        await callOrReplay(journal.replay, { callIndex }, tool, { id: 'other' }, live).catch(fail);
      }
      return noteFor(journal, 'runtime_error');
    };

    const atThatCall = await noteOf(resumedJournal(), [1, 'orders.void'], [2, 'orders.note']);
    const before = await noteOf(resumedRun(), [0, 'orders.list']);

    expect(live).not.toHaveBeenCalled();
    for (const note of [atThatCall, before]) {
      expect(note).toContain('call 2 ("orders.void") did not run with the corrected arguments');
      expect(note).toContain('Already ran: call 1 ("orders.get"); send only the calls that did not run');
    }
  });

  it('says nothing once that call ran, its script got the refusal and went on, or nothing was corrected', () => {
    const ran = resumedJournal();
    ran.begin('orders.void', { id: 'o2' }, 1).succeed({ voided: true });
    const refused = resumedJournal();
    refused.refuse('orders.void', { id: 'o2' }, 1, DENIAL);

    expect(noteFor(ran, 'tool_error')).toBeUndefined();
    expect(noteFor(refused, 'ok')).toBeUndefined();
    expect(noteFor(resumedJournal({}), 'tool_error')).toBeUndefined();
  });
});

describe('pausedRunOf', () => {
  it('keeps the corrected arguments a resume sent when the run pauses at that same call again', () => {
    const journal = journalWithReplay();
    journal.refuse('orders.void', { id: 'o1' }, 0, APPROVAL);
    const previous: RunReplaySource = {
      journal: [],
      pending: { call: { position: 1, tool: 'orders.void', argumentsHash: 'x' }, arguments: { id: 'o2' } },
    };
    const startedAt = new Date().toISOString();
    const run = { scriptHash: 'x', status: 'needs_approval', startedAt, endedAt: startedAt, journal: [] };
    const pauseOf = (source?: RunReplaySource) =>
      pausedRunOf(run as unknown as CodeCallRunInput, 'needs_approval', journal, { script: 'x' }, LIMITS, source)?.run
        .pause;

    expect(pauseOf(previous)).toMatchObject({ call: { position: 1 }, arguments: { id: 'o2' } });
    expect(pauseOf()).not.toHaveProperty('arguments');
  });
});

describe('pausing inside a parallel()', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Five calls that reached the host at once, as a parallel()'s do; the one at `stopAt` is refused with `decision`. */
  function parallelOfFive(stopAt: number, decision: CodeCallCallDecision = APPROVAL): RunJournal {
    const journal = journalWithReplay();
    for (let index = 0; index < 5; index++) journal.replay?.decisionOf(index, 'orders.note', { index });
    for (let index = 0; index < 5; index++) {
      if (index === stopAt) journal.refuse('orders.note', { index }, index, decision);
      else journal.begin('orders.note', { index }, index).succeed({ noted: index });
    }
    return journal;
  }

  it('pauses at the call that needs approval with the calls after it recorded, which a resume answers from the record', async () => {
    const journal = parallelOfFive(2);

    const pending = pendingCallOf('needs_approval', journal) as CodeCallJournalEntry;
    const source = resumeSourceOf(journal, pending);

    expect(pending).toMatchObject({ position: 3 });
    expect(source.journal.map((entry) => [entry.position, entry.result])).toEqual([
      [1, { noted: 0 }],
      [2, { noted: 1 }],
      [4, { noted: 3 }],
      [5, { noted: 4 }],
    ]);
    const resumed = new RunReplay(source);
    expect(resumed.answerOf({ callIndex: 2 }, 'orders.note', { index: 2 })).toBeUndefined();
    await expect(resumed.answerOf({ callIndex: 3 }, 'orders.note', { index: 3 })).resolves.toEqual({ noted: 3 });
  });

  it('does not pause while a call beside it is still running: it may have run, and nothing records what it did', () => {
    const journal = journalWithReplay();
    journal.begin('orders.note', { index: 0 }, 0).succeed({});
    journal.refuse('orders.void', {}, 1, APPROVAL);
    journal.begin('orders.export', {}, 2);

    expect(pendingCallOf('needs_approval', journal)).toBeUndefined();
    expect(pausableSoFar(journal)).toBe(true);
  });

  it('asks again the calls after the paused one that did not run, and answers a refused one before it from the record', () => {
    const journal = journalWithReplay();
    journal.begin('orders.refund', {}, 0).fail(createToolCallError(TOOL_CALL_ERROR_CODES.VALIDATION, 'orders.refund'));
    journal.markMoot(1);
    journal.refuse('orders.void', {}, 1, APPROVAL);
    journal.refuse('orders.note', {}, 2, DENIAL);
    journal.begin('orders.note', { index: 3 }, 3).succeed({ noted: 3 });

    const pending = pendingCallOf('needs_approval', journal) as CodeCallJournalEntry;

    expect(pending).toMatchObject({ position: 2 });
    expect(resumeSourceOf(journal, pending).journal.map((entry) => entry.position)).toEqual([1, 4]);
  });

  it('pauses at the refusal the run ended with, not at one the script caught and went on from', () => {
    const journal = journalWithReplay();
    journal.replay?.decisionOf(0, 'orders.note', {});
    journal.refuse('orders.note', {}, 0, DENIAL);
    journal.replay?.decisionOf(1, 'orders.get', {});
    journal.begin('orders.get', {}, 1).succeed({ id: 'o1' });
    journal.replay?.decisionOf(2, 'orders.void', {});
    journal.refuse('orders.void', {}, 2, DENIAL);
    journal.replay?.endedWith([0, 2]);

    expect(pendingCallOf('denied', journal)).toMatchObject({ position: 3 });
  });

  it('pauses at the second of two refusals a parallel() got at once when the script caught the first', () => {
    const journal = journalWithReplay();
    for (const index of [0, 1, 2]) journal.replay?.decisionOf(index, 'orders.void', { index });
    journal.begin('orders.void', { index: 0 }, 0).succeed({ voided: 0 });
    journal.refuse('orders.void', { index: 1 }, 1, DENIAL);
    journal.refuse('orders.void', { index: 2 }, 2, DENIAL);

    expect(pendingCallOf('denied', journal)).toBeUndefined();
    journal.replay?.endedWith([2]);
    expect(pendingCallOf('denied', journal)).toMatchObject({ position: 3 });
  });

  it('does not pause at a refusal after which the script made another call: it caught it', () => {
    const journal = journalWithReplay();
    journal.replay?.decisionOf(0, 'orders.void', {});
    journal.refuse('orders.void', {}, 0, DENIAL);
    journal.replay?.decisionOf(1, 'orders.get', {});
    journal.begin('orders.get', {}, 1).succeed({});
    journal.replay?.endedWith([0]);

    expect(pendingCallOf('denied', journal)).toBeUndefined();
  });

  it('pauses at the first call refused before its tool whose failure the script ended with, and asks the next again', () => {
    const journal = journalWithReplay();
    const { replay } = journal;
    const refused = (index: number) => {
      const error = markRefusedBeforeTool(createToolCallError(TOOL_CALL_ERROR_CODES.VALIDATION, 'orders.refund'));
      replay?.failedLive(index, error);
      return error;
    };
    for (let index = 0; index < 4; index++) replay?.answerOf({ callIndex: index }, 'orders.refund', { index });
    journal.begin('orders.refund', { index: 0 }, 0).succeed({ refunded: 1 });
    journal.begin('orders.refund', { index: 1 }, 1).fail(refused(1));
    journal.begin('orders.refund', { index: 2 }, 2).fail(refused(2));
    journal.begin('orders.refund', { index: 3 }, 3).succeed({ refunded: 4 });
    replay?.released(1);
    replay?.released(2);

    expect(pendingCallOf('runtime_error', journal)).toBeUndefined();
    replay?.endedWith([1, 2]);
    const pending = pendingCallOf('runtime_error', journal) as CodeCallJournalEntry;

    expect(pending).toMatchObject({ position: 2 });
    expect(pendingCallOf('ok', journal)).toBeUndefined();
    expect(resumeSourceOf(journal, pending).journal.map((entry) => entry.position)).toEqual([1, 4]);
  });

  it('judges a record with calls after the paused one by its whole run, not by recorded times', () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const replay = new RunReplay();
    replay.appliedByRuntime(true, true);
    const journal = new RunJournal({ keepResults: true, replay });
    replay.decisionOf(0, 'orders.get', {});
    journal.begin('orders.get', {}, 0).succeed({});
    now.mockReturnValue(start + 6000);
    replay.decisionOf(1, 'orders.void', {});
    journal.refuse('orders.void', {}, 1, APPROVAL);

    expect(pendingCallOf('needs_approval', journal)).toMatchObject({ position: 2 });

    replay.decisionOf(2, 'orders.note', {});
    journal.begin('orders.note', {}, 2).succeed({});

    expect(pendingCallOf('needs_approval', journal)).toBeUndefined();
  });

  it('keeps what the script read up to the last call a resume answers from the record', () => {
    jest.spyOn(Date, 'now').mockReturnValue(5000);
    const journal = journalWithReplay();
    const { replay } = journal;
    replay?.clock();
    replay?.decisionOf(0, 'orders.void', {});
    replay?.clock();
    replay?.decisionOf(1, 'orders.note', {});
    replay?.clock();
    journal.refuse('orders.void', {}, 0, APPROVAL);
    journal.begin('orders.note', {}, 1).succeed({});

    const pending = pendingCallOf('needs_approval', journal) as CodeCallJournalEntry;

    expect(resumeSourceOf(journal, pending).clock).toEqual([5000, 5000]);
  });
});

describe('holding a refusal in a run that can pause', () => {
  it('journals a needs_approval once the call running beside it settled, and a refusal the run never gave not at all', async () => {
    const journal = journalWithReplay();
    const hooks = journaledReviewHooks(
      { pre: async (input) => (input.phase === 'call' && input.callIndex === 2 ? DENIAL : APPROVAL) },
      journal,
    );
    const running = journal.begin('orders.export', {}, 0);
    const order: string[] = [];

    const answer = async (callIndex: number, tool: string) => {
      const decision = await hooks.pre?.(callInput(callIndex, tool));
      order.push(`${callIndex}:${decision?.decision}`);
    };
    const approval = answer(1, 'orders.void');
    const denial = answer(2, 'orders.note');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);

    running.succeed({ exported: true });
    await Promise.all([approval, denial]);

    expect(order).toEqual(['1:needs_approval', '2:denied']);
    expect(journal.entriesSoFar().map((entry) => [entry.position, entry.decision?.decision])).toEqual([
      [1, undefined],
      [2, 'needs_approval'],
    ]);
    expect(pendingCallOf('needs_approval', journal)).toMatchObject({ position: 2 });
  });

  it('answers at once in a run that cannot pause', async () => {
    const journal = new RunJournal();
    const hooks = journaledReviewHooks({ pre: async () => APPROVAL }, journal);
    journal.begin('orders.export', {}, 0);

    await expect(hooks.pre?.(callInput(1, 'orders.void'))).resolves.toEqual(APPROVAL);
    expect(journal.entriesSoFar()).toHaveLength(2);
  });
});
