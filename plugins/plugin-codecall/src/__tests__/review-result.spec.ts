import { callsStillRunning, reviewResultOf, unpausedResultOf, withNote } from '../review/review-result';
import type { PendingApproval } from '../review/run-review';

const pending: PendingApproval = {
  reference: { id: 'codecall:approval:x', toolName: 'users.close' },
  call: { toolName: 'users.close', args: { id: 'u1' } },
};

describe('reviewResultOf', () => {
  const failedAt = (phase: 'script' | 'call') => ({ status: 'review_failed' as const, reason: 'timeout', phase });

  it('says how to go on after a failed review', () => {
    const messageOf = (...args: Parameters<typeof reviewResultOf>) => {
      const result = reviewResultOf(...args);
      return result.status === 'review_failed' ? result.error.message : '';
    };

    expect(messageOf(failedAt('script'))).toContain('the same script can be sent again');
    expect(messageOf(failedAt('script'), undefined, 'approval')).toMatch(
      /No call ran now, .* Send only the calls that did not run, in a new script\.$/,
    );
    expect(messageOf(failedAt('script'), undefined, 'pause')).toContain('codecall:resume the run again');
    expect(messageOf(failedAt('call'), undefined, 'pause')).toContain('The calls before it ran');
  });
});

describe('unpausedResultOf', () => {
  it('asks for its own script for an approval after effects in a run that was not kept paused', () => {
    const result = unpausedResultOf({ status: 'needs_approval', reason: 'destructive' }, pending, ['mail.send']);

    expect(result).toEqual({
      status: 'needs_changes',
      findings: [expect.objectContaining({ rule: 'approval-after-effects', toolName: 'users.close' })],
    });
  });

  it('keeps an approval with no effects before it, and any other result', () => {
    const asked = { status: 'needs_approval' as const, reason: 'destructive' };

    expect(unpausedResultOf(asked, pending, [])).toBe(asked);
    expect(unpausedResultOf({ status: 'ok', result: 1 }, pending, ['mail.send'])).toEqual({ status: 'ok', result: 1 });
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
