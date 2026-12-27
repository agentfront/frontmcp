import ElicitationResultFlow from '../elicitation-result.flow';

const PENDING = { elicitId: 'elicit-1', sessionId: 'session-1', mode: 'form', requestId: 7 };

/** The pending record `lookupPending` keeps for an answer sent under `requestId`, with `PENDING` in the store. */
async function pendingFoundFor(
  requestId?: string | number,
  stored: object = PENDING,
  questionId?: string,
): Promise<unknown> {
  const set = jest.fn();
  const flow = {
    logger: { verbose: jest.fn() },
    scope: { elicitationStore: { getPending: jest.fn(async () => stored) } },
    state: { required: { sessionId: 'session-1' }, requestId, questionId, set },
  };
  await ElicitationResultFlow.prototype.lookupPending.call(flow);
  return set.mock.calls.find(([key]) => key === 'pendingRecord')?.[1];
}

describe('ElicitationResultFlow lookupPending', () => {
  it('finds the pending question for an answer under the id it was asked with', async () => {
    expect(await pendingFoundFor(7)).toEqual(PENDING);
  });

  it.each([
    ['another id', 8],
    ['the same number as a string', '7'],
  ])('finds none for an answer under %s', async (_, requestId) => {
    expect(await pendingFoundFor(requestId)).toBeUndefined();
  });

  it('finds none for an answer under an id when the pending question was stored without one', async () => {
    expect(await pendingFoundFor(7, { ...PENDING, requestId: undefined })).toBeUndefined();
  });

  it('finds the question an answer names, and none once another one was asked under the same elicitation', async () => {
    const stored = { ...PENDING, questionId: 'question 2' };
    expect(await pendingFoundFor(undefined, stored, 'question 2')).toEqual(stored);
    expect(await pendingFoundFor(undefined, stored, 'question 1')).toBeUndefined();
  });

  it('finds the pending question by session alone when the caller matched the answer to its request itself', async () => {
    expect(await pendingFoundFor(undefined)).toEqual(PENDING);
  });
});

describe('ElicitationResultFlow publishResult', () => {
  it('hands the answer on under the id of its question', async () => {
    const publishResult = jest.fn();
    const elicitResult = { status: 'decline' };
    const flow = {
      logger: { verbose: jest.fn(), warn: jest.fn() },
      scope: { elicitationStore: { publishResult } },
      state: {
        required: { sessionId: 'session-1' },
        pendingRecord: { ...PENDING, questionId: 'question 1' },
        elicitResult,
        set: jest.fn(),
      },
    };
    await ElicitationResultFlow.prototype.publishResult.call(flow);
    expect(publishResult.mock.calls).toEqual([['elicit-1', 'session-1', elicitResult, 'question 1']]);
  });
});
