/** An answer is taken only once it is checked: where the check cannot be loaded, the caller gets the error. */
import { z } from '@frontmcp/lazy-zod';

import { checkedElicitAnswer } from '../checked-elicit-answer';

jest.mock('../unmatched-answer-text', () => {
  throw new Error('the check cannot be loaded');
});

const form = z.object({ confirmed: z.boolean() });

describe('an answer whose check cannot be loaded', () => {
  it.each([
    ['matches the form', { confirmed: true }],
    ['does not match it', { confirmed: 'yes' }],
  ])('is not accepted when it %s', async (_what, content) => {
    await expect(checkedElicitAnswer({ status: 'accept', content }, form)).rejects.toThrow(
      'the check cannot be loaded',
    );
  });

  it('is still taken when it declines, which has nothing to check', async () => {
    await expect(checkedElicitAnswer({ status: 'decline' }, form)).resolves.toEqual({ status: 'decline' });
  });
});
