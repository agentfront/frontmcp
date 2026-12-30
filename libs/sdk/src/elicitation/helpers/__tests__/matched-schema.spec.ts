import 'reflect-metadata';

import { z, type ZodType } from '@frontmcp/lazy-zod';

import { InvalidInputError } from '../../../errors';
import { checkedElicitAnswer } from '../checked-elicit-answer';

const text = z.string();
const long = 'a'.repeat(12_000);

const answerWith = (code: string, schema: ZodType) =>
  checkedElicitAnswer({ status: 'accept', content: { code } }, z.object({ code: schema }));

describe('The steps of the patterns that an answer is matched with', () => {
  it.each<[string, ZodType, string]>([
    ['with a flag', text.regex(/[a-z]+@/i), long.toUpperCase()],
    ['with the flag `v`', text.regex(new RegExp('[a-z]+@', 'v')), long],
    ['before a pipe', text.regex(/[a-z]+@/).pipe(text), long],
    ['behind a pipe', text.pipe(text.regex(/[a-z]+@/)), long],
    ['between two pipes', text.pipe(text.regex(/[a-z]+@/)).pipe(text), long],
    ['before a transform', text.regex(/[a-z]+@/).transform((code) => code.trim()), long],
    ['behind a preprocess', z.preprocess((code) => code, text.regex(/[a-z]+@/)), long],
    ['with a flag, before a pipe', text.regex(/[a-z]+@/i).pipe(text), long.toUpperCase()],
    ['with a flag, behind a pipe', text.pipe(text.regex(/[a-z]+@/i)), long.toUpperCase()],
    ['with two flags, in two places', z.union([text.regex(/[a-z]+@/), text.regex(/[a-z]+@/i)]), long.toUpperCase()],
  ])('are counted for a pattern %s', async (_place, schema, tooLong) => {
    const refused = answerWith(tooLong, schema);
    await expect(refused).rejects.toThrow(InvalidInputError);
    await expect(refused).rejects.toMatchObject({
      validationErrors: [
        { path: ['code'], message: expect.stringContaining('is not matched with the pattern [a-z]+@') },
      ],
    });

    expect(await answerWith('abc@', schema)).toEqual({ status: 'accept', content: { code: 'abc@' } });
  });

  it.each<[string, ZodType]>([
    ['with a flag', text.regex(/^[a-z]+$/i)],
    ['with a flag, before a pipe', text.regex(/^[a-z]+$/i).pipe(text)],
    ['that only the flag `v` can read', text.regex(new RegExp('^[\\p{L}--[0-9]]+$', 'v'))],
  ])('have no limit for a linear pattern %s', async (_place, schema) => {
    const code = long.toUpperCase();

    expect(await answerWith(code, schema)).toEqual({ status: 'accept', content: { code } });
  });
});
