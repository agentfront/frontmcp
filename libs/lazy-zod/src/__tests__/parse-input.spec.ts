import { z } from 'zod';

import { internalZ, isOverLimits, lazyZ, safeParseInput, safeParseInputAsync } from '../index';
import { PARTS_WITH_ALL_PROBLEMS } from '../parse-input';

const NOTE = 'the value is large: there can be more problems than the ones named';
const texts = z.array(z.string());

const messagesOf = (parsed: { success: boolean; error?: z.ZodError }) => parsed.error?.issues.map((i) => i.message);

describe('safeParseInput', () => {
  it('names every problem of a small list, as Zod does', async () => {
    const list = Array(PARTS_WITH_ALL_PROBLEMS).fill(1);

    const parsed = safeParseInput(texts, list);

    expect(parsed.error?.issues).toHaveLength(PARTS_WITH_ALL_PROBLEMS);
    expect(parsed.error?.issues).toEqual(texts.safeParse(list).error?.issues);
    expect((await safeParseInputAsync(texts, list)).error?.issues).toEqual(parsed.error?.issues);
  });

  // Fails with a later Zod that a copy of a schema does not work with
  it('names the first problems of a large list', async () => {
    const list = Array(PARTS_WITH_ALL_PROBLEMS + 1).fill(1);
    const expected = [
      {
        code: 'invalid_type',
        expected: 'string',
        path: [0],
        message: 'Invalid input: expected string, received number',
      },
      { code: 'custom', path: [], message: NOTE },
    ];

    expect(safeParseInput(texts, list).error?.issues).toEqual(expected);
    expect((await safeParseInputAsync(texts, list)).error?.issues).toEqual(expected);
  });

  it('names the first problems of a small value too, where the caller asks for no more', () => {
    const [first] = texts.safeParse([1]).error?.issues ?? [];

    expect(safeParseInput(texts, [1, 2, 3], { firstProblems: true }).error?.issues).toEqual([first]);
    expect(safeParseInput(texts, ['a', 'b'], { firstProblems: true })).toEqual({ success: true, data: ['a', 'b'] });
    const large = Array(PARTS_WITH_ALL_PROBLEMS + 1).fill(1);
    expect(messagesOf(safeParseInput(texts, large, { firstProblems: true }))).toEqual([first?.message, NOTE]);
  });

  it.each([
    ['an object', (item: z.ZodType) => z.object({ list: z.array(item) })],
    ['a union', (item: z.ZodType) => z.object({ list: z.union([z.array(item), z.array(z.boolean())]) })],
    ['a catchall', (item: z.ZodType) => z.object({}).catchall(z.array(item))],
    ["lazyZ's schema", (item: z.ZodType) => lazyZ(() => z.object({ list: z.array(item) }))],
    ["internalZ's schema", (item: z.ZodType) => internalZ.object({ list: internalZ.array(item) })],
  ])('names the first problems of a large list in %s', (_name, schemaOf) => {
    const parsed = safeParseInput(schemaOf(z.object({ id: z.string() })), { list: Array(2_100).fill({ id: 1 }) });

    expect(messagesOf(parsed)?.length).toBeLessThan(5);
    expect(messagesOf(parsed)?.at(-1)).toBe(NOTE);
  });

  it('calls no getter of the value more often than the schema itself', () => {
    const read = jest.fn(() => 'a');
    const unread = jest.fn(() => {
      throw new Error('the schema does not read it');
    });
    const valueOf = (list: unknown[]) =>
      Object.defineProperties(
        { list },
        { id: { get: read, enumerable: true }, extra: { get: unread, enumerable: true } },
      );
    const schema = z.object({ id: z.string(), list: texts });

    for (const list of [['b'], Array(PARTS_WITH_ALL_PROBLEMS + 1).fill('b')]) {
      expect(safeParseInput(schema, valueOf(list)).data).toEqual({ id: 'a', list });
    }
    expect(read).toHaveBeenCalledTimes(2);

    const more = Object.defineProperty(['a'], '1', { get: unread });
    expect(safeParseInput(schema, { id: 'a', list: ['b'], more }).data).toEqual({ id: 'a', list: ['b'] });
    expect(unread).not.toHaveBeenCalled();
  });

  it('counts the parts at every depth', () => {
    const rows = (count: number) => Array.from({ length: count }, () => ({ cells: ['a', 1] }));
    const schema = z.array(z.object({ cells: texts }));

    // A row is four parts: itself, `cells` and its two items
    expect(safeParseInput(schema, rows(1_000)).error?.issues).toHaveLength(1_000);
    expect(messagesOf(safeParseInput(schema, rows(1_001)))).toHaveLength(2);
  });

  it('does not count the bytes of binary data', () => {
    const parsed = safeParseInput(z.object({ file: z.unknown(), a: z.string(), b: z.string() }), {
      file: new Uint8Array(PARTS_WITH_ALL_PROBLEMS + 1),
    });

    expect(messagesOf(parsed)).toHaveLength(2);
  });

  it('gives the data of a large value that fits, and runs the functions of its schema once', async () => {
    const calls = { preprocess: 0, transform: 0, refine: 0 };
    const count = (name: keyof typeof calls) => (calls[name] += 1);
    const schema = z.object({
      list: z.preprocess((value) => (count('preprocess'), value), z.array(z.union([z.number(), z.string()]))),
      size: z.string().transform((text) => (count('transform'), Number(text))),
      unit: z
        .string()
        .default('mm')
        .refine(() => count('refine') > 0),
      note: z.number().catch(0),
    });
    const list = Array.from({ length: 5_000 }, (_, index) => (index % 2 ? index : `${index}`));

    expect(safeParseInput(schema, { list, size: '3', note: 'none', extra: true })).toEqual({
      success: true,
      data: { list, size: 3, unit: 'mm', note: 0 },
    });
    expect(calls).toEqual({ preprocess: 1, transform: 1, refine: 1 });

    await safeParseInputAsync(schema, { list, size: '3' });
    expect(calls).toEqual({ preprocess: 2, transform: 2, refine: 2 });
  });

  it('runs the functions of a schema once for a large value that does not fit', async () => {
    let calls = 0;
    const schema = z.object({ size: z.string().transform(() => (calls += 1)), list: texts });

    expect(safeParseInput(schema, { size: '3', list: Array(5_000).fill(1) }).success).toBe(false);
    expect(calls).toBe(1);
    expect((await safeParseInputAsync(schema, { size: '3', list: Array(5_000).fill(1) })).success).toBe(false);
    expect(calls).toBe(2);
  });

  it('takes a value that holds itself', () => {
    const value: Record<string, unknown> = { id: 'a' };
    value['self'] = value;

    expect(safeParseInput(z.object({ id: z.string() }), value)).toEqual({ success: true, data: { id: 'a' } });
  });
});

describe('isOverLimits', () => {
  it('knows a refusal for the limits from one that names a problem, or none', () => {
    const list = Array(PARTS_WITH_ALL_PROBLEMS + 1).fill(1);
    const custom = (message: string) => new z.ZodError([{ code: 'custom', path: [], message, input: undefined }]);

    expect(isOverLimits(custom(NOTE))).toBe(true);
    expect(isOverLimits(custom('no'))).toBe(false);
    expect(isOverLimits(new z.ZodError([]))).toBe(false);
    expect(isOverLimits(safeParseInput(texts, list).error ?? custom(NOTE))).toBe(false);
  });
});
