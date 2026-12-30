import { z } from '@frontmcp/lazy-zod';

import { payloadProblemOf } from '../payload-problem';

const problemOf = (schema: z.ZodType, data: unknown) => payloadProblemOf(schema.safeParse(data).error);

describe('payloadProblemOf', () => {
  it('names the path and the reason of the first problem only', () => {
    const lines = z.object({ lines: z.array(z.object({ sku: z.string() })) });
    const problem = problemOf(lines, { lines: Array.from({ length: 500 }, () => ({ sku: 7 })) });

    expect(problem).toMatch(/^lines\.0\.sku: /);
    expect(problem).not.toContain('lines.1');
  });

  it('cuts a long reason', () => {
    const keys = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`unknown-key-${index}`, 1]));

    expect(problemOf(z.strictObject({}), keys).length).toBeLessThanOrEqual(303);
  });

  it('gives the text of any other failure', () => {
    expect(payloadProblemOf(new Error('no schema'))).toBe('no schema');
    expect(payloadProblemOf('no text')).toBe('no text');
  });
});
