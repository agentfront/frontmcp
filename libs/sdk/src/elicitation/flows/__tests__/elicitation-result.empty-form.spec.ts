import ElicitationResultFlow from '../elicitation-result.flow';

function flowWith(content: unknown, requestedSchema: Record<string, unknown>) {
  return {
    logger: { verbose: jest.fn(), warn: jest.fn() },
    state: {
      action: 'accept',
      content,
      pendingRecord: { elicitId: 'elicit-1', sessionId: 's1', mode: 'form', requestedSchema },
    },
  };
}

describe('ElicitationResultFlow validateContent with an accepted form and no content', () => {
  it('accepts a form with no fields, such as a confirmation code, answered without content', async () => {
    await expect(
      ElicitationResultFlow.prototype.validateContent.call(flowWith(undefined, { type: 'object', properties: {} })),
    ).resolves.toBeUndefined();
    await expect(
      ElicitationResultFlow.prototype.validateContent.call(flowWith(undefined, { type: 'object' })),
    ).resolves.toBeUndefined();
  });

  it('still refuses a missing answer to a form with fields', async () => {
    const withRequired = { type: 'object', properties: { age: { type: 'number' } }, required: ['age'] };
    const withOptional = { type: 'object', properties: { note: { type: 'string' } } };

    await expect(
      ElicitationResultFlow.prototype.validateContent.call(flowWith(undefined, withRequired)),
    ).rejects.toThrow('Invalid elicitation result content');
    await expect(
      ElicitationResultFlow.prototype.validateContent.call(flowWith(undefined, withOptional)),
    ).rejects.toThrow('Invalid elicitation result content');
  });

  it('refuses a missing answer to a form whose required fields sit inside allOf', async () => {
    const composed = {
      type: 'object',
      allOf: [{ properties: { code: { type: 'string' } }, required: ['code'] }],
    };

    await expect(ElicitationResultFlow.prototype.validateContent.call(flowWith(undefined, composed))).rejects.toThrow(
      'Invalid elicitation result content',
    );
  });
});
