import { z } from '@frontmcp/lazy-zod';

import { checkedElicitAnswer } from '../checked-elicit-answer';

describe('checkedElicitAnswer with an accepted answer and no content', () => {
  it('takes it for a form with no fields', async () => {
    await expect(checkedElicitAnswer({ status: 'accept' }, z.object({}), { mode: 'form' })).resolves.toEqual({
      status: 'accept',
      content: {},
    });
  });

  it('refuses it for a form with fields, required or optional', async () => {
    await expect(checkedElicitAnswer({ status: 'accept' }, z.object({ age: z.number() }))).rejects.toThrow(
      'does not match the requested schema',
    );
    await expect(checkedElicitAnswer({ status: 'accept' }, z.object({ note: z.string().optional() }))).rejects.toThrow(
      'does not match the requested schema',
    );
  });
});
