import { EffectsOfRun } from '../review/effects-of-run';
import {
  callsStillRunning,
  unpausedResultOf,
  withCallsNow,
  withNextStep,
  withNote,
  withUnfinishedCalls,
} from '../review/review-result';
import type { PendingApproval } from '../review/run-review';

const pending: PendingApproval = {
  reference: { id: 'codecall:approval:x', toolName: 'users.close' },
  call: { toolName: 'users.close', args: { id: 'u1' } },
};

const called = (ran: string[]) => new EffectsOfRun(() => ({ ran, started: [], calledOff: [] }));

describe('unpausedResultOf', () => {
  it('asks for its own script for an approval after effects in a run that was not kept paused', () => {
    const result = unpausedResultOf(
      { status: 'needs_approval', reason: 'destructive' },
      pending,
      called(['mail.send']),
    );

    expect(result).toEqual({
      status: 'needs_changes',
      findings: [expect.objectContaining({ rule: 'approval-after-effects', toolName: 'users.close' })],
    });
  });

  it('keeps an approval with no effects before it, and any other result', () => {
    const asked = { status: 'needs_approval' as const, reason: 'destructive' };

    expect(unpausedResultOf(asked, pending, called([]))).toBe(asked);
    expect(unpausedResultOf({ status: 'ok', result: 1 }, pending, called(['mail.send']))).toEqual({
      status: 'ok',
      result: 1,
    });
  });
});

describe('withCallsNow', () => {
  it('writes an answer as it was, field for field, when each call had ended', () => {
    const effects = called(['mail.send']);
    const result = unpausedResultOf({ status: 'needs_approval', reason: 'destructive' }, pending, effects);

    expect(JSON.stringify(withCallsNow(result, effects))).toBe(JSON.stringify(result));
  });
});

describe('withUnfinishedCalls', () => {
  const unfinished = 'Did not run, as the run ended first: call 2 ("mail.send")';

  it('says it where the agent reads why the run ended', () => {
    const bad = { rule: 'input-schema', message: 'must be a string' };
    const timeout = { status: 'timeout' as const, error: { message: 'timed out' } };
    const failed = (why: string) => ({ status: 'review_failed' as const, error: { message: why } });

    expect(withUnfinishedCalls({ status: 'denied', reason: 'no.' }, unfinished)).toEqual({
      status: 'denied',
      reason: `no. ${unfinished}`,
    });
    expect(withUnfinishedCalls({ status: 'needs_approval', reason: 'destructive' }, unfinished)).toEqual({
      status: 'needs_approval',
      reason: `destructive. ${unfinished}`,
    });
    expect(withUnfinishedCalls({ status: 'needs_changes', findings: [bad] }, unfinished)).toEqual({
      status: 'needs_changes',
      findings: [bad, { rule: 'unfinished-calls', message: unfinished }],
    });
    expect(
      withUnfinishedCalls(failed('No. The calls before it ran, and their effects are not rolled back.'), unfinished),
    ).toEqual(failed(`No. The effects of the calls that ran before it are not rolled back. ${unfinished}`));
    expect(withUnfinishedCalls(timeout, unfinished)).toEqual({
      status: 'timeout',
      error: { message: `timed out. ${unfinished}` },
    });
  });

  it('keeps a result as it is when each call ended, and one of a script that returned', () => {
    const denied = { status: 'denied' as const, reason: 'no' };
    const ok = { status: 'ok' as const, result: 1 };

    expect(withUnfinishedCalls(denied, '')).toBe(denied);
    expect(withUnfinishedCalls(ok, unfinished)).toBe(ok);
  });
});

describe('withNote', () => {
  const finding = (message: string) => ({ rule: 'corrected-arguments', message });

  it('says it where the agent reads why the run ended', () => {
    const error = { source: 'tool' as const, message: 'Tool "x" failed', toolName: 'x' };

    expect(withNote({ status: 'ok', result: 1, logs: ['a'] }, 'It is over')).toMatchObject({
      logs: ['a', 'It is over'],
    });
    expect(withNote({ status: 'denied', reason: 'no' }, 'It is over')).toMatchObject({ reason: 'no. It is over' });
    expect(withNote({ status: 'denied', reason: 'no.' }, 'It is over')).toMatchObject({ reason: 'no. It is over' });
    expect(withNote({ status: 'tool_error', error }, 'It is over')).toMatchObject({
      error: { message: 'Tool "x" failed. It is over', toolName: 'x' },
    });
    expect(withNote({ status: 'needs_changes', findings: [finding('a')] }, 'It is over')).toMatchObject({
      findings: [finding('a'), finding('It is over')],
    });
  });

  it('does not count the calls still running at the time limit, which the note names', () => {
    const timedOut = (calls: number) => ({
      status: 'timeout' as const,
      error: { message: `Script execution timed out after 900ms${callsStillRunning(calls)}` },
    });

    expect(timedOut(2).error.message).toMatch(/\(2 tool calls were still running; .* not rolled back\)$/);
    for (const calls of [0, 1, 2]) {
      expect(withNote(timedOut(calls), 'It is over')).toEqual({
        status: 'timeout',
        error: { message: 'Script execution timed out after 900ms. It is over' },
      });
      expect(withNote(timedOut(calls), undefined)).toEqual(timedOut(calls));
    }
  });

  it('leaves out that a call wants a script of its own', () => {
    const ownScript = { rule: 'approval-after-effects', message: 'x needs a person', suggestion: 'Send only x' };

    expect(withNote({ status: 'needs_changes', findings: [ownScript] }, 'It is over')).toEqual({
      status: 'needs_changes',
      findings: [finding('It is over')],
    });
  });

  it('keeps the reason of another finding, not its suggestion', () => {
    const overBudget = { rule: 'budget-exceeded', message: 'The budget is used up', toolName: 'x' };
    const findings = [{ ...overBudget, suggestion: 'Send x and the calls after it' }];

    expect(withNote({ status: 'denied', reason: 'no', findings }, 'It is over')).toStrictEqual({
      status: 'denied',
      reason: 'no. It is over',
      findings: [overBudget],
    });
    expect(withNote({ status: 'needs_changes', findings }, 'It is over')).toStrictEqual({
      status: 'needs_changes',
      findings: [overBudget, finding('It is over')],
    });
  });

  it('asks nobody for an approval nothing goes on with, and changes nothing without a note', () => {
    const asked = { status: 'needs_approval' as const, reason: 'destructive', approval: { id: 'a', toolName: 'x' } };

    expect(withNote(asked, 'It is over')).toEqual({
      status: 'needs_changes',
      findings: [finding('destructive. It is over')],
    });
    expect(withNote(asked, undefined)).toBe(asked);
  });
});

describe('withNextStep', () => {
  const runId = 'run-1';
  const paused = { call: { position: 3, tool: 'orders.refund' }, expiresAt: '2026-11-25T15:30:00.000Z' };
  const pausedBefore = 'The run is paused before call 3, "orders.refund", which did not run. ';
  const repeats = 'Do not send the script again: that would repeat the calls that ran';
  const corrected =
    `${pausedBefore}To make it with other arguments, call codecall.resume with "runId": "run-1", "position": 3 and ` +
    `"arguments"; to make it as it was, once what stopped it is fixed, send the "runId" alone. ${repeats}`;

  it('says which call a run paused for an approval did not make, and how to resume it', () => {
    expect(withNextStep({ status: 'needs_approval', reason: 'destructive.' }, { runId, paused })).toEqual({
      status: 'needs_approval',
      reason: `destructive. ${pausedBefore}After the approval, call codecall.resume with "runId": "run-1". ${repeats}`,
    });
  });

  it('says how to correct the call a run paused before for another reason, where the agent reads why', () => {
    const bad = { rule: 'input-schema', message: 'must be a string', suggestion: 'id: "1"' };
    const other = { rule: 'input-schema', message: 'must be a number' };
    const failed = { source: 'tool' as const, toolName: 'orders.refund', message: 'Invalid input', code: 'VALIDATION' };

    expect(withNextStep({ status: 'needs_changes', findings: [bad, other] }, { runId, paused })).toEqual({
      status: 'needs_changes',
      findings: [{ ...bad, message: `must be a string. ${corrected}` }, other],
    });
    expect(withNextStep({ status: 'denied', reason: 'not now' }, { runId, paused })).toEqual({
      status: 'denied',
      reason: `not now. ${corrected}`,
    });
    expect(withNextStep({ status: 'tool_error', error: failed }, { runId, paused })).toEqual({
      status: 'tool_error',
      error: { ...failed, message: `Invalid input. ${corrected}` },
    });
  });

  it('says to send the script again after an approval, or once fixed, when that repeats nothing', () => {
    const findings = [{ rule: 'input-schema', message: 'must be a string' }];

    expect(withNextStep({ status: 'needs_approval', reason: 'destructive' }, { runId })).toEqual({
      status: 'needs_approval',
      reason: 'destructive. After the approval, send the same script again',
    });
    expect(withNextStep({ status: 'needs_changes', findings }, { runId, madeNoCall: true })).toEqual({
      status: 'needs_changes',
      findings: [
        {
          rule: 'input-schema',
          message: 'must be a string. Nothing ran: fix each finding and send the whole script again',
        },
      ],
    });
  });

  it.each([
    ['a run that made calls before it was refused', { status: 'needs_changes' as const, findings: [] }, {}],
    ['a failed tool call', { status: 'timeout' as const, error: { message: 'timed out' } }, { madeNoCall: true }],
    ['a failed review', { status: 'review_failed' as const, error: { message: 'resume it' } }, { runId, paused }],
    ['a result', { status: 'ok' as const, result: 1 }, { runId }],
  ])('leaves %s as it is', (_what, result, run) => {
    expect(withNextStep(result, run)).toBe(result);
  });
});
