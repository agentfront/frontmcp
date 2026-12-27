import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import { createToolCallError, SelfReferenceError, TOOL_CALL_ERROR_CODES } from '../errors';
import { markToolReached } from '../runs/call-stage';
import { journalMetadataOf, jsonBytes, reachedTool, RunJournal } from '../runs/run-journal';
import { RunReplay } from '../runs/run-replay';

describe('RunJournal', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('numbers calls in the order the tool handler was entered, whatever order they settle in', () => {
    const journal = new RunJournal();
    const first = journal.begin('users.get', { id: 1 });
    const second = journal.begin('users.list', {});
    second.succeed({ users: [] });
    first.fail(createToolCallError(TOOL_CALL_ERROR_CODES.EXECUTION, 'users.get'));

    expect(journal.close().map(({ position, tool, outcome }) => ({ position, tool, outcome }))).toEqual([
      { position: 1, tool: 'users.get', outcome: 'failure' },
      { position: 2, tool: 'users.list', outcome: 'success' },
    ]);
  });

  it("places each call at Enclave's position for it, also when a review hook let a later call reach the handler first", () => {
    const journal = new RunJournal({ keepResults: true });
    journal.begin('users.get', { id: 2 }, 1).succeed({ id: 2 });
    journal.begin('users.get', { id: 1 }, 0).succeed({ id: 1 });
    journal.refuse('users.delete', { id: 1 }, 2, { decision: 'needs_approval', reason: 'destructive' });

    expect(
      journal.close().map(({ position, outcome, phase, decision }) => ({ position, outcome, phase, decision })),
    ).toEqual([
      { position: 1, outcome: 'success', phase: undefined, decision: undefined },
      { position: 2, outcome: 'success', phase: undefined, decision: undefined },
      {
        position: 3,
        outcome: 'failure',
        phase: 'review',
        decision: { decision: 'needs_approval', reason: 'destructive' },
      },
    ]);
  });

  it('keeps the full name of the tool each call reached, for a run that can be replayed, and hands it on', () => {
    const journal = new RunJournal({ keepResults: true });
    const call = journal.begin('users.get', { id: 1 }, 0);
    journal.reaches(0, { fullName: 'crm.users.get' });
    call.succeed({ id: 1 });
    const recorded = journal.close();
    expect(recorded).toEqual([expect.objectContaining({ tool: 'users.get', fullName: 'crm.users.get' })]);

    const next = new RunJournal({ replay: new RunReplay({ journal: [...recorded] }) });
    next.begin('users.get', { id: 1 }, 0).succeed({ id: 1 });
    expect(next.close()).toEqual([expect.objectContaining({ fullName: 'crm.users.get' })]);
    expect(journalMetadataOf(recorded)[0]).not.toHaveProperty('fullName');
  });

  it('keeps the arguments a call is judged with again, for a run that can be replayed, and hands them on', () => {
    const journal = new RunJournal({ keepResults: true });
    const call = journal.begin('users.get', { id: 1 }, 0);
    journal.reaches(0, { fullName: 'crm.users.get', arguments: { id: 1 } });
    call.succeed({ id: 1 });
    const recorded = journal.close();
    expect(recorded).toEqual([expect.objectContaining({ arguments: { id: 1 } })]);

    const next = new RunJournal({ keepResults: true, replay: new RunReplay({ journal: [...recorded] }) });
    next.begin('users.get', { id: 1 }, 0).succeed({ id: 1 });
    expect(next.close()).toEqual([expect.objectContaining({ arguments: { id: 1 } })]);
    expect(journalMetadataOf(recorded)[0]).not.toHaveProperty('arguments');
  });

  it('counts those arguments with the results, and keeps neither past maxResultBytes', () => {
    const journal = new RunJournal({ keepResults: true, maxResultBytes: 40 });
    journal.begin('users.get', { id: 1 }, 0).succeed({ id: 1 });
    journal.begin('users.find', {}, 1);
    journal.reaches(1, { fullName: 'crm.users.find', arguments: { name: 'x'.repeat(40) } });

    const [first, second] = journal.close();
    expect(first).not.toHaveProperty('result');
    expect(second).not.toHaveProperty('arguments');
    expect(journal.replayable).toBe(false);
  });

  it('counts the arguments of a call it replays once when the call runs again', () => {
    const args = { name: 'x'.repeat(20) };
    const recorded = new RunJournal({ keepResults: true });
    recorded.begin('users.find', args, 0);
    recorded.reaches(0, { fullName: 'crm.users.find', arguments: args });
    const replay = new RunReplay({ journal: [...recorded.close()] });

    const journal = new RunJournal({ keepResults: true, maxResultBytes: 50, replay });
    const call = journal.begin('users.find', args, 0);
    journal.reaches(0, { fullName: 'crm.users.find', arguments: args });
    call.succeed({ id: 1 });

    expect(journal.close()).toEqual([expect.objectContaining({ arguments: args, result: { id: 1 } })]);
  });

  it('hashes the canonical JSON of the arguments, so key order does not change the hash', () => {
    const journal = new RunJournal();
    journal.begin('users.find', { name: 'Ada', limit: 2 });
    journal.begin('users.find', { limit: 2, name: 'Ada' });

    const [first, second] = journal.close();
    expect(first.argumentsHash).toBe(sha256Hex(canonicalJson({ limit: 2, name: 'Ada' })));
    expect(second.argumentsHash).toBe(first.argumentsHash);
  });

  it('hashes arguments canonical JSON refuses by their JSON text', () => {
    const journal = new RunJournal();
    journal.begin('users.tag', [undefined]);
    journal.begin('users.list', undefined);

    const [array, none] = journal.close();
    expect(array.argumentsHash).toBe(sha256Hex('[null]'));
    expect(none.argumentsHash).toBe(sha256Hex('null'));
  });

  it.each([
    [TOOL_CALL_ERROR_CODES.ACCESS_DENIED, 'access'],
    [TOOL_CALL_ERROR_CODES.NOT_FOUND, 'access'],
    [TOOL_CALL_ERROR_CODES.VALIDATION, 'input'],
    [TOOL_CALL_ERROR_CODES.RATE_LIMITED, 'limit'],
    [TOOL_CALL_ERROR_CODES.RESULT_TOO_LARGE, 'result'],
    [TOOL_CALL_ERROR_CODES.EXECUTION, 'execute'],
    [TOOL_CALL_ERROR_CODES.TIMEOUT, 'execute'],
  ])('records a call that failed with %s in the %s phase', (code, phase) => {
    const journal = new RunJournal();
    journal.begin('users.get', {}).fail(createToolCallError(code, 'users.get'));

    expect(journal.close()[0]).toMatchObject({ outcome: 'failure', phase });
  });

  it('records a self-reference in the access phase, and an error without a code in the execute phase', () => {
    const journal = new RunJournal();
    journal.begin('codecall.execute', {}).fail(new SelfReferenceError('codecall.execute'));
    journal.begin('users.get', {}).fail(new Error('boom'));
    journal.begin('users.get', {}).fail(null);

    expect(journal.close().map((entry) => entry.phase)).toEqual(['access', 'execute', 'execute']);
  });

  it('records a failure in the execute phase once the call flow entered its tool, whatever its code', () => {
    const journal = new RunJournal();
    const refusedByTool = markToolReached(createToolCallError(TOOL_CALL_ERROR_CODES.VALIDATION, 'users.update'), true);
    journal.begin('users.update', {}).fail(refusedByTool);
    journal.begin('users.update', {}).fail(createToolCallError(TOOL_CALL_ERROR_CODES.VALIDATION, 'users.update'));

    const [ran, refused] = journal.close();
    expect([ran.phase, refused.phase]).toEqual(['execute', 'input']);
    expect([reachedTool(ran), reachedTool(refused)]).toEqual([true, false]);
  });

  it.each([
    [false, 'access'],
    [true, 'execute'],
    [undefined, 'execute'],
  ])('records a failure whose code names no phase by whether its tool was reached: %s', (reached, phase) => {
    const journal = new RunJournal();
    const error = createToolCallError(TOOL_CALL_ERROR_CODES.EXECUTION, 'users.update');
    journal.begin('users.update', {}).fail(reached === undefined ? error : markToolReached(error, reached));

    const [entry] = journal.close();
    expect(entry.phase).toBe(phase);
    expect(reachedTool(entry)).toBe(phase === 'execute');
  });

  it('has the calls and kept values of the run it replays as their record has them, whatever the script does now', () => {
    const recorded = new RunJournal({ keepResults: true });
    recorded.begin('codecall.keep', { name: 'total', value: 1 }, 0).succeed(undefined);
    recorded.begin('users.get', { id: 'u1' }, 2).succeed({ id: 'u1' });
    const replay = new RunReplay({ journal: [...recorded.close()] });
    const journal = new RunJournal({ keepResults: true, replay });
    journal.begin('codecall.keep', { name: 'total', value: 2 }, 0).fail(new Error('another value'));
    journal.begin('users.update', { id: 'u1' }, 1).succeed({ id: 'u1' });

    expect(journal.entriesOfRun).toMatchObject([
      { position: 1, kind: 'keep', name: 'total', outcome: 'success' },
      { position: 2, tool: 'users.update' },
      { position: 3, tool: 'users.get', outcome: 'success' },
    ]);
  });

  it('drops the results it kept once they pass maxResultBytes, and its run can no longer be replayed', () => {
    const replay = new RunReplay();
    replay.appliedByRuntime(true);
    const journal = new RunJournal({ keepResults: true, maxResultBytes: 1024, replay });
    journal.begin('pages.read', { page: 1 }).succeed({ text: 'a'.repeat(600) });
    expect(journal.replayable).toBe(true);

    journal.begin('pages.read', { page: 2 }).succeed({ text: 'b'.repeat(600) });
    journal.begin('pages.read', { page: 3 }).succeed({ text: 'c' });

    expect(journal.replayable).toBe(false);
    expect(journal.close().map((entry) => [entry.outcome, entry.resultBytes, entry.result])).toEqual([
      ['success', jsonBytes({ text: 'a'.repeat(600) }), undefined],
      ['success', jsonBytes({ text: 'b'.repeat(600) }), undefined],
      ['success', jsonBytes({ text: 'c' }), undefined],
    ]);
  });

  it("records a result's size and duration, and the result itself only with keepResults", () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const result = { id: 1, name: 'Zoë' };
    const without = new RunJournal();
    const withResults = new RunJournal({ keepResults: true });
    const plain = without.begin('users.get', { id: 1 });
    const kept = withResults.begin('users.get', { id: 1 });
    now.mockReturnValue(1_025);
    plain.succeed(result);
    kept.succeed(result);

    const [plainEntry] = without.close();
    expect(plainEntry).toEqual({
      position: 1,
      tool: 'users.get',
      argumentsHash: sha256Hex('{"id":1}'),
      outcome: 'success',
      durationMs: 25,
      resultBytes: jsonBytes(result),
    });
    expect(withResults.close()[0]).toMatchObject({ resultBytes: jsonBytes(result), result });
  });

  it('keeps and measures a detached copy of a result, which the script changing it later does not reach', () => {
    const journal = new RunJournal({ keepResults: true });
    const result = { items: [1] };
    journal.begin('items.list', {}).succeed(result);
    result.items.push(2);

    const [entry] = journal.close();
    expect(entry.result).toEqual({ items: [1] });
    expect(entry.resultBytes).toBe(jsonBytes({ items: [1] }));
  });

  it('leaves a call still running at close unfinished, and changes nothing after', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(5_000);
    const journal = new RunJournal({ keepResults: true });
    const running = journal.begin('users.slow', {});
    now.mockReturnValue(5_300);

    const entries = journal.close();
    running.succeed({ late: true });
    running.fail(new Error('late'));

    expect(entries).toEqual([expect.objectContaining({ position: 1, outcome: 'unfinished', durationMs: 300 })]);
    expect(entries[0]).not.toHaveProperty('result');
    expect(journal.close()).toBe(entries);
  });

  it('lets calls enter their tools until they are called off, and tells which were in theirs at the end', () => {
    const journal = new RunJournal();
    const ended = journal.begin('orders.get', {}, 0);
    const inTool = journal.begin('orders.note', {}, 1);
    const before = journal.begin('orders.list', {}, 2);
    expect([journal.mayEnterTool(0), journal.mayEnterTool(1)]).toEqual([true, true]);
    ended.succeed({});

    journal.callOff();

    expect(journal.mayEnterTool(2)).toBe(false);
    const entries = journal.entriesSoFar();
    expect(entries.map((entry) => journal.isUnderWay(entry))).toEqual([false, true, false]);
    expect(entries.map((entry) => journal.isOnItsWay(entry))).toEqual([false, false, true]);
    expect(entries.map((entry) => journal.hasEnded(entry))).toEqual([true, false, false]);
    // One that the run called off did not reach its tool, whatever its own end says later
    before.fail(new Error('called off'));
    expect(entries).toMatchObject([
      { outcome: 'success' },
      { outcome: 'unfinished' },
      { outcome: 'failure', phase: 'access' },
    ]);
    expect(entries.map(reachedTool)).toEqual([true, true, false]);
    expect(journal.running()).toBe(1);
    inTool.succeed({});
    expect(journal.running()).toBe(0);
  });

  it('lets a call that used an approval enter its tool once the others are called off', () => {
    const journal = new RunJournal();
    journal.begin('orders.list', {}, 0);
    const approved = journal.begin('orders.void', {}, 1);
    journal.markApproved(1);

    journal.callOff();

    expect([0, 1].map((callIndex) => journal.isCalledOff(callIndex))).toEqual([true, false]);
    expect(journal.entriesSoFar().map((entry) => journal.isUnderWay(entry))).toEqual([false, true]);
    expect([0, 1].map((callIndex) => journal.mayEnterTool(callIndex))).toEqual([false, true]);
    approved.succeed({});
    expect(journal.running()).toBe(0);
  });

  it('leaves a call off that was called off before it used an approval', () => {
    const journal = new RunJournal();
    journal.begin('orders.void', {}, 0);
    journal.callOff();

    journal.markApproved(0);

    expect(journal.entriesSoFar().map((entry) => journal.isOnItsWay(entry))).toEqual([true]);
    expect(journal.mayEnterTool(0)).toBe(false);
  });

  it('calls off a call that used an approval too when it is asked to', () => {
    const journal = new RunJournal();
    journal.begin('orders.void', {}, 0);
    journal.begin('orders.list', {}, 1);
    journal.markApproved(0);
    expect(journal.mayEnterTool(1)).toBe(true);

    expect(journal.callOff({ evenApproved: true })).toBe(1);

    expect([0, 1].map((callIndex) => journal.isCalledOff(callIndex))).toEqual([true, false]);
    expect(journal.entriesSoFar().map((entry) => journal.isOnItsWay(entry))).toEqual([true, false]);
  });

  it('tells the calls in review: none that has its entry, is a kept value or ended the run as its review failed', () => {
    const journal = new RunJournal();
    ['orders.list', 'orders.void', 'orders.note', 'codecall.keep', 'orders.audit'].forEach((tool, callIndex) =>
      journal.markInReview(callIndex, tool),
    );
    journal.begin('orders.list', {}, 0);
    journal.refuse('orders.void', {}, 1, { decision: 'denied', reason: 'No' });
    journal.markReviewFailed(4);

    expect(journal.callsInReview).toEqual([{ position: 3, tool: 'orders.note' }]);
    expect(journal.isClosed).toBe(false);
    expect(journal.close()).toHaveLength(2);
    expect(journal.isClosed).toBe(true);
  });

  it('takes a call without its number for one in its tool, since nobody can say when it enters it', () => {
    const journal = new RunJournal();
    journal.begin('orders.note', {});

    journal.callOff();

    expect(journal.entriesSoFar()).toMatchObject([{ outcome: 'unfinished' }]);
    expect(journal.entriesSoFar().map((entry) => journal.isUnderWay(entry))).toEqual([true]);
  });

  it('keeps the first 128 characters of a tool name', () => {
    const journal = new RunJournal();
    journal.begin('x'.repeat(5000), {});

    expect(journal.close()[0].tool).toBe('x'.repeat(128));
  });

  it('tells its observer when each call starts and ends, with the values only when it keeps them', () => {
    const started: number[] = [];
    const ended: Array<[number, string, unknown]> = [];
    const observer = {
      callStarted: (entry: { position: number }) => started.push(entry.position),
      callEnded: (entry: { position: number; outcome: string }, values?: unknown) =>
        ended.push([entry.position, entry.outcome, values]),
    };
    const journal = new RunJournal({ keepValues: true, observer });
    journal.begin('users.get', { id: 1 }).succeed({ id: 1 });
    journal.begin('users.get', { id: 2 }).fail(new Error('no'));
    journal.begin('users.slow', {});
    journal.close();

    expect(started).toEqual([1, 2, 3]);
    expect(ended).toEqual([
      [1, 'success', { arguments: { id: 1 }, result: { id: 1 } }],
      [2, 'failure', { arguments: { id: 2 } }],
      [3, 'unfinished', { arguments: {} }],
    ]);
    expect(journal.close()[0]).not.toHaveProperty('result');
  });

  it('ends a call whose result has no JSON form as a success of 0 bytes', () => {
    const callEnded = jest.fn();
    const journal = new RunJournal({ observer: { callStarted: jest.fn(), callEnded } });
    journal.begin('users.count', {}).succeed(BigInt(1));

    expect(journal.close()[0]).toMatchObject({ outcome: 'success', resultBytes: 0 });
    expect(callEnded).toHaveBeenCalledTimes(1);
  });

  it('marks keep and recall with their kind and name, keeps the recalled value for resume, and never their values for a trace', () => {
    const journal = new RunJournal({ keepResults: true, keepValues: true });
    journal.begin('codecall.keep', { name: 'overdue', value: ['inv-1'] }).succeed(undefined);
    journal.begin('codecall.recall', { name: 'overdue' }).succeed(['inv-1']);
    journal.begin('users.get', { id: 1 }).succeed({ id: 1 });

    const [keep, recall, tool] = journal.close();
    expect(keep).toMatchObject({ tool: 'codecall.keep', kind: 'keep', name: 'overdue', outcome: 'success' });
    expect(recall).toMatchObject({ tool: 'codecall.recall', kind: 'recall', name: 'overdue', result: ['inv-1'] });
    expect(tool).not.toHaveProperty('kind');
    expect(journal.valuesOf(keep)).toBeUndefined();
    expect(journal.valuesOf(recall)).toBeUndefined();
    expect(journal.valuesOf(tool)).toEqual({ arguments: { id: 1 }, result: { id: 1 } });
  });

  it('keeps no values without keepValues', () => {
    const journal = new RunJournal();
    journal.begin('users.get', { id: 1 }).succeed({ id: 1 });

    expect(journal.valuesOf(journal.close()[0])).toBeUndefined();
  });

  it('settles a call once', () => {
    const journal = new RunJournal();
    const call = journal.begin('users.get', {});
    call.succeed({ id: 1 });
    call.fail(new Error('after success'));

    expect(journal.close()[0]).toMatchObject({ outcome: 'success' });
    expect(journal.close()[0]).not.toHaveProperty('phase');
  });
});

describe('jsonBytes', () => {
  it('counts UTF-8 bytes of the JSON, and nothing for undefined', () => {
    expect(jsonBytes({ a: 'é' })).toBe(new TextEncoder().encode('{"a":"é"}').byteLength);
    expect(jsonBytes(undefined)).toBe(0);
  });
});
