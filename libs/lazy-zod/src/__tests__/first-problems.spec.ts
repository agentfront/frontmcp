import { z } from 'zod';
import * as mini from 'zod/mini';

import { peerDependencies } from '../../package.json';
import { z as lazyZ, safeParseInput, safeParseInputAsync } from '../index';

jest.setTimeout(30_000);

const NOTE = 'the value is large: there can be more problems than the ones named';
const COUNT = 4_100;
const ids = z.array(z.string());

const messagesOf = (parsed: { success: boolean; error?: z.ZodError }) => parsed.error?.issues.map((i) => i.message);
/** The size of a set of objects that have no other keys. */
const sizeOf = (shape: z.ZodRawShape) =>
  z.preprocess((value) => new Set(value as object[]), z.set(z.strictObject(shape))).transform((set) => set.size);
const recordOf = <T>(value: T) => Object.fromEntries(Array.from({ length: COUNT }, (_, i) => [`key${i}`, value]));
const listOf = <T>(value: T): T[] => Array<T>(COUNT).fill(value);

/** Freezes a schema with all it holds, except Zod's own classes. */
function deepFrozen<T extends object>(value: T, seen = new Set<unknown>()): T {
  if (seen.has(value)) return value;
  seen.add(value);
  for (const { value: part } of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (typeof part === 'object' && part !== null) deepFrozen(part, seen);
  }
  return Object.freeze(value);
}

const wrongText = 'Invalid input: expected string, received number';

describe('the first problems of a large value', () => {
  it.each([
    ['a record of objects', z.record(z.string(), z.object({ id: z.string() })), recordOf({ id: 1 })],
    ['a record of a union', z.record(z.string(), z.union([z.object({ id: z.string() }), ids])), recordOf({ id: 1 })],
    ['a record in a list', z.array(z.record(z.string(), z.number())), [recordOf(1), recordOf('a')]],
    ['a record with checks', z.record(z.string(), z.string().min(2)), recordOf('')],
    ['a list with checks', z.array(z.string().min(2)).min(1), listOf('')],
    ['a set of fields of the caller', z.object({}).catchall(z.string().min(2)), recordOf('')],
  ])('names the first wrong item of %s', async (_name, schema: z.ZodType, value) => {
    const parsed = safeParseInput(schema, value);

    expect(parsed.error?.issues[0]).toEqual(schema.safeParse(value).error?.issues[0]);
    expect(messagesOf(parsed)?.slice(1)).toEqual([NOTE]);
    expect((await safeParseInputAsync(schema, value)).error?.issues).toEqual(parsed.error?.issues);
  });

  it('gives the data of a value that fits, for every kind of schema', async () => {
    type Tree = { name: string; children?: Tree[]; byName?: Record<string, Tree> };
    const tree: z.ZodType<Tree> = z.object({
      name: z.string(),
      get children() {
        return z.array(tree).optional();
      },
      byName: z.lazy(() => z.record(z.string(), tree)).optional(),
    });
    // A new schema on each read
    const chain = (): z.ZodType =>
      z.object({
        get next() {
          return chain().optional();
        },
      });
    const mark = Symbol('mark');
    let made = 0;
    const schema = z.object({
      list: ids,
      tree,
      chain: chain(),
      [mark]: z.record(z.string(), z.number()),
      made: z.array(z.number()).default(() => [(made += 1)]),
      kind: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a'), of: ids }),
        z.object({ kind: z.literal('b') }),
      ]),
      both: z.intersection(z.record(z.string().regex(/^x/), z.number()), z.object({ y: ids })),
      rest: z.tuple([z.string()], z.record(z.string(), z.number())),
      caught: z.record(z.string(), z.number()).catch({ none: 0 }),
      piped: z.preprocess((value) => [value], ids).transform((list) => list.length),
      open: z.looseObject({ of: ids }).readonly(),
    });
    const leaf = { name: 'leaf' };
    const value = {
      list: listOf('a'),
      tree: { name: 'root', children: [leaf, { ...leaf, children: [leaf] }], byName: { a: leaf } },
      chain: { next: { next: {} } },
      [mark]: { a: 1 },
      kind: { kind: 'a', of: ['b'], extra: true },
      both: { x1: 1, y: ['c'] },
      rest: ['d', { e: 1 }, { f: 2 }],
      caught: { g: 'none' },
      piped: 'h',
      open: { of: [], more: 1 },
    };

    const parsed = safeParseInput(schema, value);

    expect(made).toBe(1);
    expect(parsed).toEqual({
      success: true,
      data: { ...value, made: [1], kind: { kind: 'a', of: ['b'] }, caught: { none: 0 }, piped: 1 },
    });
    expect(parsed.data?.[mark]).toEqual({ a: 1 });
    expect((await safeParseInputAsync(schema, value)).data).toEqual({ ...parsed.data, made: [2] });
  });

  it('leaves the schema as it is', () => {
    const item = z.record(z.string(), z.string());
    const schema = z.object({ items: z.array(item) });
    const internals = [schema, schema.shape.items, item].map(({ _zod: { parse, run, def } }) => ({
      parse,
      run,
      ...def,
    }));

    safeParseInput(schema, { items: listOf({ a: 1 }) });

    expect([schema, schema.shape.items, item].map(({ _zod: { parse, run, def } }) => ({ parse, run, ...def }))).toEqual(
      internals,
    );
    expect(schema.safeParse({ items: [{ a: 1 }, { a: 2, b: 3 }] }).error?.issues).toHaveLength(3);
  });

  it('takes a frozen schema', () => {
    const schema = z.object({ items: z.record(z.string(), z.object({ id: z.string() })) });
    schema.safeParse({});
    deepFrozen(schema);

    expect(messagesOf(safeParseInput(schema, { items: recordOf({ id: 1 }) }))).toHaveLength(2);
    expect(safeParseInput(schema, { items: recordOf({ id: 'a' }) }).success).toBe(true);
  });

  it('takes a schema that was frozen before its first use, which has no method then', async () => {
    const frozen = () => Object.freeze(z.array(z.string()));
    expect(() => frozen().safeParse(listOf('a'))).toThrow(TypeError);
    for (const value of [['a'], listOf('a')]) {
      expect(safeParseInput(frozen(), value).data).toEqual(value);
      expect((await safeParseInputAsync(frozen(), value)).data).toEqual(value);
    }

    expect(messagesOf(safeParseInput(z.object({ items: frozen() }), { items: listOf(1) }))).toHaveLength(2);
  });

  it.each<[string, () => z.ZodArray<z.ZodString>]>([
    [
      'cannot be built',
      () => {
        throw new Error('built before');
      },
    ],
    [
      'throws',
      () => {
        const copy = z.array(z.string());
        copy._zod.run = () => {
          throw new Error('not the first one');
        };
        return copy;
      },
    ],
  ])('uses the schema itself if its copy %s', (_what, build) => {
    const items = z.array(z.string());
    const constr = jest.fn(build);
    Object.assign(items._zod, { constr });
    const schema = z.object({ items });

    expect(safeParseInput(schema, { items: listOf('a') }).success).toBe(true);
    expect(messagesOf(safeParseInput(schema, { items: listOf(1) }))).toHaveLength(COUNT);
    expect(constr).toHaveBeenCalled();
  });

  it.each<[string, () => z.ZodType]>([
    ['any value', () => z.any()],
    ['any value with a check', () => z.any().refine(() => true)],
    ['a function of the host', () => z.custom(() => true)],
    [
      'two sides that need all problems',
      () =>
        z.intersection(
          ids.transform((list) => list),
          z.any(),
        ),
    ],
  ])('takes a frozen schema that is used itself: %s', async (_name, schemaOf) => {
    expect(safeParseInput(Object.freeze(schemaOf()), listOf('a')).data).toEqual(listOf('a'));
    expect((await safeParseInputAsync(Object.freeze(schemaOf()), listOf('a'))).data).toEqual(listOf('a'));
  });

  it('names a problem of the host that has a field with the name of one of Zod', () => {
    const own = z
      .any()
      .superRefine((_value, ctx) => ctx.addIssue({ code: 'custom', message: 'no', errors: ['more'] } as never));
    const caught = own.catch((({ error }: { error: z.ZodError }) => error.issues.length) as never);

    expect(messagesOf(safeParseInput(z.object({ ids, own }), { ids: listOf('a') }))).toEqual(['no', NOTE]);
    expect(safeParseInput(z.object({ ids, caught }), { ids: listOf('a') }).data).toEqual({
      ids: listOf('a'),
      caught: 1,
    });
  });

  describe('calls the functions of the host once', () => {
    /** Beside a list that makes the value large: `part`, and a number that counts the parses. */
    const besides = (part: z.ZodType) => {
      const next = jest.fn(() => next.mock.calls.length);
      return { schema: z.object({ items: ids, part, parses: z.number().default(next) }), next };
    };
    const wrong = z.array(z.string().min(2)).prefault(['a']);
    const later = z.preprocess(async (value) => value, ids);

    it.each<[string, z.ZodType, object, unknown]>([
      ['an optional field drops the problems of its prefault', wrong.optional(), {}, undefined],
      ['an exact optional field does', z.exactOptional(wrong), {}, undefined],
      ['an optional item does', z.array(wrong.optional()), { part: [undefined] }, [undefined]],
      ['a catch takes another value after a promise', later.catch(['b']), { part: listOf(1) }, ['b']],
      [
        'a union takes an option while another one waits',
        later.or(z.array(z.number())),
        { part: listOf(1) },
        listOf(1),
      ],
    ])('if %s', async (_name, part, value, data) => {
      const { schema, next } = besides(part);

      const parsed = await safeParseInputAsync(schema, { items: listOf('a'), ...value });

      expect(parsed.data).toEqual({ items: listOf('a'), part: data, parses: 1 });
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('if one of them throws, and gives its error on', async () => {
      const failure = new TypeError('the host is not ready');
      const check = jest.fn().mockImplementationOnce(() => {
        throw failure;
      });
      const schema = z.array(z.string()).refine(check.mockReturnValue(true));

      expect(() => safeParseInput(schema, listOf('a'))).toThrow(failure);
      expect(check).toHaveBeenCalledTimes(1);

      check.mockImplementationOnce(() => {
        throw failure;
      });
      await expect(safeParseInputAsync(schema, listOf('a'))).rejects.toBe(failure);
      expect(check).toHaveBeenCalledTimes(2);
    });
  });

  it('throws an error of the stack in a function of the host too, and calls it once', () => {
    const check = jest.fn().mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    const schema = z.array(z.string()).refine(check.mockReturnValue(true));

    expect(() => safeParseInput(schema, listOf('a'))).toThrow(RangeError);
    expect(check).toHaveBeenCalledTimes(1);
    expect(safeParseInput(schema, listOf('a')).success).toBe(true);
  });

  describe('calls each function of a schema as often as Zod does', () => {
    const texts = z.array(z.string().min(2));
    const rows = z.array(z.strictObject({ id: z.string() }));
    type Count = () => void;
    const wraps: [string, (seen: Count) => z.ZodType, unknown][] = [
      ['two async superRefine()', (seen) => ids.superRefine(async () => seen()).superRefine(async () => seen()), 'a'],
      [
        'async refine() and superRefine()',
        (seen) => ids.refine(async () => (seen(), true)).superRefine(async () => seen()),
        'a',
      ],
      [
        'an async transform and a pipe',
        (seen) => ids.transform(async (list) => (seen(), list)).pipe(ids.superRefine(() => seen())),
        'a',
      ],
      ['superRefine() in an option', (seen) => z.union([texts.superRefine(() => seen()), ids]), 'a'],
      ['async superRefine() in an option', (seen) => z.union([texts.superRefine(async () => seen()), ids]), 'a'],
      [
        'a transform in an option',
        (seen) => z.union([rows.transform((list, _ctx) => (seen(), list)), z.any()]),
        { id: 'a', more: 1 },
      ],
      ['superRefine() in a catch', (seen) => texts.superRefine(() => seen()).catch([]), 'a'],
      ['a catch with a function', (seen) => texts.superRefine(() => seen()).catch(() => (seen(), [])), 'a'],
    ];

    it.each(wraps)('%s', async (_name, schemaOf, item) => {
      const [seen, beside] = [jest.fn(), jest.fn((text: string) => text)];
      const schema = z.object({ marker: z.string().transform(beside), list: schemaOf(seen) });

      for (const size of [10, 5_000]) {
        const value = { marker: 'a', list: Array(size).fill(item) };
        const expected = await schema.safeParseAsync(value);
        const calls = seen.mock.calls.length;
        seen.mockClear();
        beside.mockClear();
        expect(await safeParseInputAsync(schema, value)).toEqual(expected);
        expect([beside.mock.calls.length, seen.mock.calls.length]).toEqual([1, calls]);
        seen.mockClear();
      }
    });
  });

  /** A schema without a copy. */
  const replaced = z.object({ id: z.string() });
  const { run } = replaced._zod;
  replaced._zod.run = (payload, ctx) => run(payload, ctx);

  describe('answers each value by itself, whatever was parsed before,', () => {
    const late = z.array(
      z.preprocess(
        (value) => value,
        z.lazy(() => replaced),
      ),
    );
    const twice = ids.superRefine(async () => undefined).superRefine(async () => undefined);

    it.each<[string, z.ZodType, unknown]>([
      ['with a part that is not copied', late, [{ id: 'a' }]],
      ['with two async functions of one schema', twice, ['a']],
    ])('%s', async (_name, part, value) => {
      const check = jest.fn(async () => true);
      const later = z.preprocess(async (items) => items, ids);
      const short = z.array(z.string().min(2)).superRefine(() => undefined);
      const keys = z.record(z.string().regex(/^a/), z.any());
      const optional = z.object({ short, keys }).partial().shape;
      const schema = z.object({ first: z.string().refine(check), part, items: ids, later, ...optional });
      const input = { first: 'a', part: value, items: listOf('a'), later: [] };

      for (let round = 0; round < 3; round++) {
        check.mockClear();
        expect((await safeParseInputAsync(schema, input)).data).toEqual(input);
        expect(check).toHaveBeenCalledTimes(1);

        for (const wrong of [{ items: listOf(1) }, { later: listOf(1) }]) {
          check.mockClear();
          expect(messagesOf(await safeParseInputAsync(schema, { ...input, ...wrong }))).toEqual([wrongText, NOTE]);
          expect(check).toHaveBeenCalledTimes(1);
        }
        for (const wrong of [{ short: listOf('a') }, { keys: recordOf(1) }]) {
          check.mockClear();
          const messages = messagesOf(await safeParseInputAsync(schema, { ...input, ...wrong }));
          expect(messages?.length).toBeLessThan(COUNT);
          expect(messages?.at(-1)).toBe(NOTE);
          expect(check).toHaveBeenCalledTimes(1);
        }
      }

      const failure = new Error('only once');
      check.mockRejectedValueOnce(failure);
      await expect(safeParseInputAsync(schema, input)).rejects.toBe(failure);
      expect((await safeParseInputAsync(schema, input)).data).toEqual(input);
    });

    it('names the first wrong key of a record that is the whole schema', async () => {
      const check = jest.fn(() => true);
      const schema = z.record(z.string().regex(/^a/).refine(check), twice);
      const right = Object.fromEntries(Array.from({ length: COUNT }, (_, i) => [`a${i}`, []]));

      expect((await safeParseInputAsync(schema, { ...right, a: ['a'] })).success).toBe(true);
      check.mockClear();
      const wrong = Object.fromEntries(Array.from({ length: COUNT }, (_, i) => [`b${i}`, []]));
      expect(messagesOf(await safeParseInputAsync(schema, { a: ['a'], ...wrong }))).toEqual([
        'Invalid key in record',
        NOTE,
      ]);
      // For the right key and the first wrong one
      expect(check).toHaveBeenCalledTimes(2);
    });

    it('and does not call the function of a list that is the whole schema for more than 4,000 problems', async () => {
      const see = jest.fn();
      const schema = z.tuple([twice], z.string().min(2)).superRefine(see);

      expect((await safeParseInputAsync(schema, [['a'], ...listOf('ab')])).success).toBe(true);
      see.mockClear();
      expect((await safeParseInputAsync(schema, [['a'], ...listOf('a')])).success).toBe(false);
      expect(see).not.toHaveBeenCalled();
    });

    describe('and takes one whose problems another option drops, at every depth', () => {
      const node = z.object({
        tags: ids.optional(),
        get next() {
          return node.optional();
        },
      });
      const slow = z.object({
        tags: ids.optional(),
        get next(): z.ZodType {
          return z.preprocess(async (value) => value, slow.optional());
        },
      });
      const wrongAt = (levels: number, tags: unknown[]) => {
        let value: object = { tags };
        for (let i = 1; i < levels; i++) value = { next: value };
        return value;
      };

      it.each<[string, z.ZodType, unknown, z.ZodType]>([
        ['two async functions', twice, ['a'], node],
        ['a part that is not copied', late, [{ id: 'a' }], node],
        // A union does not wait for an option if another one fits
        ['an option that is still read', twice, ['a'], slow],
      ])('%s', async (_name, part, own, option) => {
        const check = jest.fn(() => true);
        const schema = z.object({ first: z.string().refine(check), part, any: z.union([option, z.any()]), items: ids });

        for (const [levels, count] of [
          [60, 5],
          [160, 100],
        ]) {
          check.mockClear();
          const value = { first: 'a', part: own, any: wrongAt(levels, Array(count).fill(1)), items: listOf('a') };
          expect((await safeParseInputAsync(schema, value)).data).toEqual(value);
          expect(check).toHaveBeenCalledTimes(1);
        }
      });
    });

    it('and calls a function only for what the schema itself comes to', () => {
      const [other, seen] = [jest.fn(() => true), jest.fn((_value: unknown) => true)];
      const lateOf = () =>
        z.object({
          get late() {
            return replaced.optional();
          },
          row: z.string().refine(other),
        });
      const input = { items: listOf('a'), part: { late: { id: 'a' }, row: 'b' } };

      const parts: z.ZodType[] = [z.union([lateOf(), z.any().refine(() => other())]), lateOf().catch({ row: '' })];
      for (const part of parts) {
        other.mockClear();
        seen.mockClear();
        const schema = z.object({ items: ids, part: part.refine(seen) });
        expect(safeParseInput(schema, input).data).toEqual(input);
        expect(other).toHaveBeenCalledTimes(1);
        expect(seen.mock.calls).toEqual([[input.part]]);
      }

      // Zod drops the problem that a missing field has
      seen.mockClear();
      const part = { row: 'b' };
      expect(safeParseInput(z.object({ items: ids, part: lateOf().refine(seen) }), { ...input, part }).data).toEqual({
        ...input,
        part,
      });
      expect(seen.mock.calls).toEqual([[part]]);
    });

    it('but reads a value once for one async function beside others', async () => {
      const calls = jest.fn();
      const part = ids.superRefine(() => calls()).superRefine(async () => calls());

      await safeParseInputAsync(z.object({ items: ids, part }), { items: listOf('a'), part: [] });
      expect(calls).toHaveBeenCalledTimes(2);
    });

    const nested = (levels: number, last: unknown, wrap: (part: never) => unknown): unknown =>
      Array.from({ length: levels }).reduce((part) => wrap(part as never), last);
    const treeOf = () => {
      const tree = z.object({
        ids: z.array(z.string()).optional(),
        get next() {
          return tree.optional();
        },
      });
      return tree;
    };

    it.each<[string, () => z.ZodType, unknown]>([
      ['a flat value', () => z.lazy(() => z.array(z.string())), listOf(1)],
      [
        'a schema of many parts',
        () => nested(40, z.array(z.string()), (a) => z.object({ a: z.optional(a) })) as z.ZodType,
        nested(40, listOf(1), (a) => ({ a })),
      ],
      ['a value with many levels', treeOf, nested(90, { ids: [1] }, (next) => ({ next }))],
    ])(
      'where the stack has little room left, and refuses one that it has no room for: %s',
      (_name, schemaOf, value) => {
        const within = (count: number, run: () => unknown): unknown => run.apply(undefined, Array(count) as []);
        const named = ['Invalid input: expected string, received number', NOTE];
        const answers = new Set<string>();

        for (let count = 0; ; count += 1_000) {
          const schema = schemaOf();
          const parse = () => messagesOf(safeParseInput(schema, value));
          let hasRoom = false;
          const answer = () => {
            // At the very end of the stack, no error can be built either
            hasRoom = within(1_000, () => true) === true;
            answers.add(String(parse()));
          };
          try {
            within(count, () => within(count, answer));
          } catch (error) {
            if (hasRoom) throw error;
            break;
          }
          expect(parse()).toEqual(named);
        }

        expect([...answers]).toEqual([String(named), 'the value has too many levels']);
      },
    );
  });

  describe('of rows that fit one of several shapes', () => {
    const FIELDS = ['id', 'ref', 'unit', 'place', 'owner'];
    const shapeOf = (letter: string) =>
      z.object(Object.fromEntries(FIELDS.map((name) => [name, z.string().startsWith(letter)])));
    const [first, second] = [shapeOf('a'), shapeOf('b')];
    const rows = Array.from({ length: 41_000 }, () => Object.fromEntries(FIELDS.map((name) => [name, 'b'])));
    const later = async () => new Promise((done) => setImmediate(done, true));
    const clear = (_row: unknown, { issues }: z.RefinementCtx) => void issues.splice(0);
    const strictOf = (names: string[]) => z.strictObject(Object.fromEntries(names.map((name) => [name, z.string()])));
    const node: z.ZodType = z.lazy(() => z.union([first, second, z.object({ children: z.array(node) })]));
    const linked: z.ZodType = first.extend({
      get next() {
        return linked.optional();
      },
    });

    it.each<[string, z.ZodType]>([
      ['a union', z.array(z.union([first, second]))],
      ['a union beside an option for another list', z.union([z.array(z.union([first, first])), z.array(second)])],
      ['a catch with a value', z.array(first.catch({}))],
      ['a catch with a function', z.array(z.record(z.string().startsWith('a'), z.string()).catch(() => ({})))],
      [
        'a missing field',
        z.array(
          z.object({
            of: z
              .any()
              .optional()
              .transform(() => rows[0] as never)
              .pipe(first.optional() as never),
          }),
        ),
      ],
      ['a set', z.array(z.preprocess((row) => new Set([row]), z.set(first)).or(second))],
      ['two sides', z.array(first.and(first).or(second))],
      ['a function that takes them away', z.array(first.readonly().superRefine(clear))],
      ['a tree', z.array(node)],
      [
        'a list in a recursive schema',
        z.array(z.object({ id: z.string(), of: z.lazy(() => linked).optional() }).or(second)),
      ],
    ])('takes a long list, and calls its function once: %s', async (_name, list) => {
      const calls = jest.fn();
      const schema = z.object({ rows: list.superRefine(calls) });

      expect(safeParseInput(schema, { rows }).success).toBe(true);
      expect((await safeParseInputAsync(schema, { rows })).success).toBe(true);
      expect(calls).toHaveBeenCalledTimes(2);
    });

    it.each<[string, z.ZodType]>([
      ['a union', z.union([first, second]).refine(later)],
      ['a catch', first.catch({}).refine(later)],
      ['an optional union', z.union([first, second]).optional().refine(later)],
      [
        'two strict sides',
        strictOf(FIELDS.slice(0, 2))
          .and(strictOf(FIELDS.slice(2)))
          .refine(later),
      ],
      ['a function that takes the problems away', first.superRefine(clear).refine(later)],
      [
        'the same after a promise',
        z
          .object({ id: z.string().refine(later).startsWith('a') })
          .superRefine(clear)
          .refine(later),
      ],
    ])('takes them where an async check comes after the shapes: %s', async (_name, row) => {
      const calls = jest.fn();
      const parsed = await safeParseInputAsync(z.array(row).superRefine(calls), rows);

      expect(parsed.success).toBe(true);
      expect(calls).toHaveBeenCalledTimes(1);
    });

    it('takes them where an option ends after the union has its answer', async () => {
      const late = first.superRefine(async () => void (await later()));
      const list = z.object({ rows: z.array(z.union([late, z.any()])) });
      const value = { rows: rows.slice(0, 25_000) };

      expect((await safeParseInputAsync(list.refine(later).pipe(list), value)).data).toEqual(value);
    });

    it('refuses a long list whose rows all wait if a function would not get all their problems', async () => {
      const count = ({ error }: { error: z.ZodError }) => error.issues.length;
      const caught = z.array(z.union([first, first, first, first.refine(later)]).catch(count as never));
      const unique = z.fromJSONSchema({ type: 'array', uniqueItems: true }) as z.ZodType;
      const lists = z.array(z.union([unique, z.any().refine(later)])).superRefine(() => undefined);

      expect(messagesOf(await safeParseInputAsync(caught, rows.slice(0, 14_000)))).toEqual([NOTE]);
      expect((await safeParseInputAsync(caught, rows.slice(0, 5_000))).data).toEqual(Array(5_000).fill(1));
      expect(messagesOf(await safeParseInputAsync(lists, Array(60).fill(listOf(1))))).toEqual([NOTE]);
      expect((await safeParseInputAsync(lists, Array(5).fill(listOf(1)))).success).toBe(true);
    });

    it.each<[string, z.ZodType]>([
      [
        'a function of an option gets the problems of all rows',
        z.union([z.array(first).superRefine(() => undefined), z.any()]),
      ],
      ['the shape that does not fit is recursive', z.array(z.union([linked, z.any()])).superRefine(() => undefined)],
    ])('refuses a long list if %s', async (_name, schema) => {
      expect(messagesOf(safeParseInput(schema, rows))).toEqual([NOTE]);
      expect(messagesOf(await safeParseInputAsync(schema, rows))).toEqual([NOTE]);
    });
  });

  describe('with many levels', () => {
    const REFUSAL = [{ code: 'custom', path: [], message: 'the value has too many levels' }];
    const node = z.object({
      get next() {
        return node.optional();
      },
    });
    const filter = z.union([
      z.object({ is: z.string() }),
      z.object({
        get and() {
          return z.array(filter);
        },
      }),
    ]);
    const nested = <T>(levels: number, wrap: (value: T) => T, value: T): T =>
      levels > 1 ? nested(levels - 1, wrap, wrap(value)) : value;
    const deep = (levels: number) => nested<object>(levels, (next) => ({ next }), {});

    it.each<[string, z.ZodType, (levels: number) => unknown, number]>([
      ['an object with an optional field', node, deep, 250],
      ['a filter', filter, (levels) => nested<object>(levels, (part) => ({ and: [part] }), { is: 'a' }), 166],
      ['any JSON', z.json(), (levels) => nested<unknown>(levels, (part) => ({ part }), 'a'), 166],
    ])('is read up to a limit, and refused above it, be it large or small: %s', async (_name, part, valueOf, most) => {
      const schema = z.object({ part, items: ids });

      for (const items of [['a'], listOf('a')]) {
        const [value, deeper] = [most, most + 1].map((levels) => ({ part: valueOf(levels), items }));
        expect(safeParseInput(schema, value).data).toEqual(value);
        expect((await safeParseInputAsync(schema, value)).data).toEqual(value);
        for (const parsed of [safeParseInput(schema, deeper), await safeParseInputAsync(schema, deeper)]) {
          expect(parsed.data).toBeUndefined();
          expect(parsed.error?.issues).toEqual(REFUSAL);
        }
      }
    });

    it('is refused with one problem beside others, and where the schema would take another value', () => {
      const part = z.union([node, z.any()]).catch({});

      for (const items of [[1, 1], listOf(1)]) {
        const parsed = safeParseInput(z.object({ part, items: ids }), { part: deep(300), items });
        expect(parsed.error?.issues).toEqual(REFUSAL);
      }
    });

    it('names the first problems only, also with fewer parts, and all of them with few levels', async () => {
      const schema = z.object({ part: node, items: ids });
      const valueOf = (levels: number) => ({ part: deep(levels), items: Array(100).fill(1) });

      for (const parseOf of [safeParseInput, safeParseInputAsync]) {
        expect((await parseOf(schema, valueOf(50))).error?.issues).toEqual(schema.safeParse(valueOf(50)).error?.issues);
        expect(messagesOf(await parseOf(schema, valueOf(60)))).toEqual([wrongText, NOTE]);
      }

      // An ordinary tree: about 500 objects at 8 levels
      const tree = z.object({
        id: z.string(),
        get parts() {
          return z.array(tree);
        },
      });
      const treeOf = (levels: number): object => ({
        id: levels,
        parts:
          levels > 1 ? [treeOf(levels - 1), ...(levels > 2 ? [treeOf(levels - 2)] : []), { id: 1, parts: [] }] : [],
      });
      const { issues } = tree.safeParse(treeOf(8)).error as z.ZodError;
      expect(issues.length).toBeGreaterThan(50);
      expect(safeParseInput(tree, treeOf(8)).error?.issues).toEqual(issues);
    });

    describe('and many problems', () => {
      const names = Array.from({ length: 20 }, (_, index) => `field${index}`);
      const fields = Object.fromEntries(names.map((name) => [name, z.string()]));
      const full = z.object({
        ...fields,
        get next() {
          return full.optional();
        },
      });
      const noted = z.object({
        notes: z.array(z.string().min(2)).optional(),
        get next() {
          return noted.optional();
        },
      });
      const notedOf = (levels: number, notes: unknown[]) => nested<object>(levels, (next) => ({ next }), { notes });

      const last = z.object({
        get next() {
          return last.optional();
        },
        ...fields,
      });
      const waiting = z.object({
        id: z.string().refine(async () => true),
        ...fields,
        get next() {
          return waiting.optional();
        },
      });
      const waitingOf = (levels: number) => nested<object>(levels, (next) => ({ id: 'a', next }), { id: 'a' });

      it.each<[string, z.ZodType, (levels: number) => object, typeof safeParseInputAsync]>([
        ['before the one that leads back', full, deep, async (schema, value) => safeParseInput(schema, value)],
        ['after it', last, deep, async (schema, value) => safeParseInput(schema, value)],
        ['of parts with an async check', waiting, waitingOf, safeParseInputAsync],
      ])('names a few of the missing fields only: %s', async (_name, schema, valueOf, parseOf) => {
        expect(messagesOf(await parseOf(schema, valueOf(25)))).toHaveLength(500);
        const parsed = await parseOf(schema, valueOf(110));
        const issues = parsed.error?.issues ?? [];
        expect(issues.length).toBeLessThan(100);
        expect(issues[0]).toMatchObject({ code: 'invalid_type', path: expect.arrayContaining(['field0']) });
        expect(issues.at(-1)?.message).toBe(NOTE);
      });

      it('gives a function fewer of them the more levels they are down', async () => {
        const forgive = jest.fn((_value: unknown, ctx: { issues: unknown[] }) => void (ctx.issues.length = 0));
        const schema = noted.superRefine(forgive);

        for (const parseOf of [safeParseInput, safeParseInputAsync]) {
          for (const [levels, count] of [
            [15, 4_000],
            [200, 100],
          ]) {
            const value = notedOf(levels, Array(count).fill('b'));
            expect((await parseOf(schema, value)).data).toEqual(value);
          }
          expect(forgive).toHaveBeenCalledTimes(2);
          expect((await parseOf(schema, notedOf(200, Array(200).fill('b')))).success).toBe(false);
          expect(forgive).toHaveBeenCalledTimes(2);
          forgive.mockClear();
        }
      });

      it('gives the function of a catch fewer of them too, and names the first ones of an intersection', async () => {
        const count = noted.catch((({ error }: { error: z.ZodError }) => error.issues.length) as never);
        const sides = noted.and(z.looseObject({ id: z.string().optional() }));
        const schema = z.object({ count, sides: sides.optional() });

        for (const parseOf of [safeParseInput, safeParseInputAsync]) {
          const countOf = async (levels: number, wrong: number) =>
            Number((await parseOf(schema, { count: notedOf(levels, Array(wrong).fill(1)) })).data?.count);
          expect([await countOf(60, 200), await countOf(200, 100)]).toEqual([200, 100]);
          expect(await countOf(240, 150)).toBeLessThan(150);

          const value = { count: {}, sides: notedOf(240, Array(5).fill(1)) };
          expect(messagesOf(await parseOf(schema, value))).toEqual([wrongText, NOTE]);
          const right = { count: {}, sides: { ...notedOf(240, ['ab']), id: 'a' } };
          expect((await parseOf(schema, right)).data).toEqual(right);
        }
      });

      it('takes a value that another option fits, and a catch replaces one that does not', async () => {
        const value = { notes: ['ab'], next: deep(110) };
        const strict = z.strictObject({
          get next() {
            return strict.optional();
          },
        });
        const rows = Array.from({ length: 2 }, () => ({ extra: 1, next: deep(110) }));

        for (const parseOf of [safeParseInput, safeParseInputAsync]) {
          expect((await parseOf(z.union([full, noted]), value)).data).toEqual(value);
          expect((await parseOf(z.union([z.array(full), z.array(z.looseObject({}))]), rows)).data).toEqual(rows);
          const calls = jest.fn(() => true);
          const beside = z.object({ first: z.string().refine(calls), rows: z.array(full).catch([]) });
          expect((await parseOf(beside, { first: 'a', rows })).data).toEqual({ first: 'a', rows: [] });
          expect(calls).toHaveBeenCalledTimes(1);

          const extra = Array.from({ length: 2 }, () => nested<object>(240, (next) => ({ extra: 1, next }), {}));
          const { error } = await parseOf(z.array(strict).pipe(z.array(z.any())), extra);
          expect(error?.issues[0].message).toBe('Unrecognized key: "extra"');
          expect(error?.issues.length).toBeLessThan(300);
          expect((await parseOf(z.union([full, full]), value)).success).toBe(false);

          // A transform behind the pipe could take the unknown keys away, but is not called for so many: refused in doubt
          const forgive = jest.fn((_rows: unknown, ctx: { issues: unknown[] }) => (ctx.issues.length = 0));
          const forgiven = z.array(strict).pipe(z.any().transform(forgive)).catch(1);
          expect(messagesOf(await parseOf(forgiven, extra))).toEqual([NOTE]);
          expect(forgive).not.toHaveBeenCalled();
        }
      });
    });

    it.each<[string, (key: z.ZodString) => z.ZodType, (deepOne: object) => unknown]>([
      [
        'a map',
        (key) => z.preprocess((rows) => new Map(rows as [string, object][]), z.map(key, node)),
        (deepOne) => [
          ['first', deepOne],
          ['later', {}],
        ],
      ],
      ['a loose record', (key) => z.looseRecord(key, node), (deepOne) => ({ first: deepOne, later: {} })],
      [
        'a set',
        (key) => z.preprocess((rows) => new Set(rows as unknown[]), z.set(z.union([key, node]))),
        (deepOne) => [deepOne, 'later'],
      ],
      [
        'the keys that a record names',
        (key) => z.record(z.enum(['first', 'later']).check(z.refine((name) => key.safeParse(name).success)), node),
        (deepOne) => ({ first: deepOne, later: {} }),
      ],
      ['a side', (key) => z.intersection(z.object({ a: node }), z.object({ b: key })), (a) => ({ a, b: 'later' })],
      [
        'the other side',
        (key) => z.intersection(node, z.any().check(z.refine(() => key.safeParse('later').success))),
        (deepOne) => deepOne,
      ],
    ])('reads no other part of %s after them', async (_name, schemaOf, valueOf) => {
      const check = jest.fn((_value: string) => true);
      const schema = schemaOf(z.string().refine(check) as z.ZodString);

      expect(safeParseInput(schema, valueOf(deep(300))).error?.issues).toEqual(REFUSAL);
      expect((await safeParseInputAsync(schema, valueOf(deep(300)))).error?.issues).toEqual(REFUSAL);
      expect(check).not.toHaveBeenCalledWith('later');
      expect(safeParseInput(schema, valueOf(deep(20))).success).toBe(true);
    });

    it('is refused beside two async functions that see the problems too', async () => {
      const own = ids.superRefine(async () => undefined).superRefine(async () => undefined);
      const id = z.string().refine(async () => {
        for (let turns = 0; turns < 20; turns++) await null;
        return true;
      });
      const chain = z.object({
        get next() {
          return chain.optional();
        },
        // Only an option of a union, far down, has too many levels
        end: z.union([z.object({ id, node }), z.string()]).optional(),
      });
      const valueOf = (levels: number) => ({
        own: ['a'],
        chain: nested<object>(240, (next) => ({ next }), { end: { id: 'a', node: deep(levels) } }),
      });

      const schema = z.object({ own, chain });
      expect((await safeParseInputAsync(schema, valueOf(12))).error?.issues).toEqual(REFUSAL);
      expect((await safeParseInputAsync(schema, valueOf(2))).success).toBe(true);
    });

    it('is taken where the schema does not go into it', () => {
      const value = { any: deep(3_000), other: deep(3_000), made: deep(3_000), items: ['a'] };
      const made = z.any().transform((part: { next: object }) => Object.keys(part.next));
      const schema = z.object({ any: z.any(), other: z.unknown(), made, items: ids });

      for (const items of [['a'], listOf('a')]) {
        const { success, data } = safeParseInput(schema, { ...value, items });
        expect([success, data?.any === value.any, data?.made]).toEqual([true, true, ['next']]);
      }
    });

    it('calls no function of the host once it is refused', async () => {
      const calls = jest.fn((_value: unknown) => true);
      const text = z.string().refine(calls);
      const { and, or, rest } = {
        and: z.object({ part: node, text, missing: z.any().refine(calls) }).refine(calls),
        or: z.object({
          part: z
            .union([node, z.any().refine(calls)])
            .catch({})
            .refine(calls),
          text,
        }),
        rest: z.record(z.string(), z.union([node, text])).transform(calls),
      };
      const replaced = z.object({ part: node.catch(calls as never), text });

      for (const pad of [[], listOf('a')]) {
        for (const schema of [and, or, rest, replaced]) {
          const value = { value: { part: deep(300), text: 'a' }, pad };
          const whole = z.object({ value: schema, pad: z.any(), after: z.preprocess(calls, z.any()) });
          expect(safeParseInput(whole, value).error?.issues).toEqual(REFUSAL);
          expect((await safeParseInputAsync(whole, value)).error?.issues).toEqual(REFUSAL);
        }
      }
      expect(calls).not.toHaveBeenCalled();

      const wait = z.preprocess(async (value) => value, z.any().refine(calls));
      await safeParseInputAsync(z.object({ wait, part: node }), { wait: 'a', part: deep(300) });
      expect(calls).not.toHaveBeenCalled();

      safeParseInput(z.record(z.string().refine(calls), node), { part: deep(300), next: {} });
      expect(calls.mock.calls).toEqual([['part']]);
    });
  });

  it('names the first problems of items with an async check', async () => {
    const check = jest.fn(async (id: string) => id.startsWith('a'));
    const schema = z.array(z.string().refine(check, 'unknown id'));

    expect(messagesOf(await safeParseInputAsync(schema, listOf('b')))).toEqual(['unknown id', NOTE]);
    expect(check).toHaveBeenCalledTimes(COUNT);
    expect((await safeParseInputAsync(schema, listOf('a'))).data).toEqual(listOf('a'));

    // Of the fields as well
    const { error } = await safeParseInputAsync(z.object({ one: schema, two: schema }), {
      one: listOf('b'),
      two: ['b'],
    });
    expect(error?.issues).toHaveLength(2);
  });

  it('names every problem of a small value that is parsed while a large one is', async () => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const schema = z.array(z.string().refine(async () => opened.then(() => true)));
    const waiting = safeParseInputAsync(schema, [...listOf('a'), 1]);

    const small = await z.array(schema).safeParseAsync([[1, 2], [3]]);
    open();

    expect(small.error?.issues).toHaveLength(3);
    expect(messagesOf(await waiting)).toHaveLength(2);
  });

  it('parses with the same schema from within a parse', () => {
    const inner: unknown[] = [];
    const schema: z.ZodType = z.record(
      z.string(),
      z.unknown().refine((value) => {
        if (value === 'parse') {
          inner.push(
            messagesOf(schema.safeParse({ a: 'no', b: 'no' })),
            messagesOf(safeParseInput(schema, recordOf('no'))),
          );
        }
        return value !== 'no';
      }, 'refused'),
    );

    expect(messagesOf(safeParseInput(schema, { first: 'parse', ...recordOf('no') }))).toEqual(['refused', NOTE]);
    expect(inner).toEqual([
      ['refused', 'refused'],
      ['refused', NOTE],
    ]);
    expect(safeParseInput(schema, { ...recordOf('yes'), last: 'parse' }).success).toBe(true);
  });

  describe('uses the schema itself, which names every problem, if a part of it is of an older Zod', () => {
    const older = <T extends z.ZodType>(schema: T, version: unknown = { major: 4, minor: 4, patch: 3 }): T => {
      Object.assign(schema._zod, { version });
      return schema;
    };

    it.each<[string, () => z.ZodType, unknown?]>([
      ['the list', () => older(z.array(z.string()))],
      ['an item', () => z.array(older(z.string()))],
      ['a part without a version', () => z.array(older(z.string(), undefined))],
      ['the keys of a record', () => z.array(z.string().or(z.record(older(z.string()), z.string())))],
    ])('%s', async (_part, schemaOf) => {
      const [schema, other] = [schemaOf(), schemaOf()];

      for (let parses = 0; parses < 2; parses++) {
        expect(messagesOf(safeParseInput(schema, listOf(1)))).toHaveLength(COUNT);
        expect(messagesOf(await safeParseInputAsync(other, listOf(1)))).toHaveLength(COUNT);
      }
      expect(safeParseInput(schema, listOf('a')).success).toBe(true);
    });

    it.each([
      ['4.5.0', '4.5.0'],
      ['4.6.0', '4.6.0'],
      ['the lowest that the package takes as its peer', peerDependencies.zod.replace('^', '')],
    ])('but not for a part of Zod %s', (_name, version) => {
      const [major, minor, patch] = version.split('.').map(Number);
      const schema = z.array(older(z.string(), { major, minor, patch }));

      expect(messagesOf(safeParseInput(schema, listOf(1)))).toEqual([wrongText, NOTE]);
    });

    it('but names the first problems if the parse comes to that part later', async () => {
      const behind = z.array(z.string().or(z.lazy(() => older(z.string()))));
      const field = z.object({
        get id() {
          return older(z.string());
        },
      });

      for (const [schema, wrong, right] of [
        [behind, 1, 'a'],
        [z.array(field), { id: 1 }, { id: 'a' }],
      ] as [z.ZodType, unknown, unknown][]) {
        for (let parses = 0; parses < 2; parses++) {
          expect(messagesOf(safeParseInput(schema, listOf(wrong)))).toHaveLength(2);
          expect(messagesOf(await safeParseInputAsync(schema, listOf(wrong)))).toHaveLength(2);
        }
        expect(safeParseInput(schema, listOf(right)).success).toBe(true);
      }
    });
  });

  describe('of an object of Zod 4.5, which does not tell its fields before it has read them', () => {
    const as45 = <T extends z.ZodObject>(schema: T): T => {
      const { def } = schema._zod;
      const { get } = Object.getOwnPropertyDescriptor(def, 'shape') as { get: () => z.ZodRawShape };
      Object.defineProperty(def, 'shape', { get: () => get.call(def), configurable: true });
      Object.assign(schema._zod, { version: { major: 4, minor: 5, patch: 0 } });
      return schema;
    };
    /** With a field that throws until `isReady`. */
    const waiting = () => {
      const state = { isReady: false };
      const part = z.looseObject({
        items: ids,
        get id() {
          if (!state.isReady) throw new Error('not ready');
          return z.string();
        },
      });
      return { state, part };
    };

    it('takes a long list of rows that fit one of several shapes', () => {
      const rowOf = (letter: string) => as45(z.object({ id: z.string().startsWith(letter), at: as45(z.object({})) }));
      const calls = jest.fn();
      const schema = as45(z.object({ rows: z.array(z.union([rowOf('a'), rowOf('b')])).superRefine(calls) }));
      const rows = Array<object>(210_000).fill({ id: 'b', at: {} });

      expect(safeParseInput(schema, { rows }).success).toBe(true);
      expect(calls).toHaveBeenCalledTimes(1);
    });

    it.each<[string, (part: z.ZodObject) => z.ZodType]>([
      ['a field', (part) => as45(z.object({ part: as45(part) }))],
      ['a z.lazy()', (part) => z.object({ part: z.lazy(() => as45(part)) })],
      [
        'behind a getter of a later Zod',
        (part) =>
          z.object({
            get part() {
              return as45(part);
            },
          }),
      ],
      ['a side of an intersection', (part) => z.object({ part: as45(part).and(z.looseObject({})) })],
      ['a side of an intersection, of a later Zod', (part) => z.object({ part: part.and(z.looseObject({})) })],
    ])('gives the error of a field that is not ready on, and names the first problems once it is: %s', (_name, of) => {
      const { state, part } = waiting();
      const schema = of(part);
      const valueOf = (item: unknown) => ({ part: { items: listOf(item), id: 'a' } });

      expect(() => safeParseInput(schema, valueOf('a'))).toThrow('not ready');
      state.isReady = true;
      expect(safeParseInput(schema, valueOf('a')).data).toEqual(valueOf('a'));
      expect(messagesOf(safeParseInput(schema, valueOf(1)))).toEqual([wrongText, NOTE]);
    });

    it('takes a value that does not come to a field without a schema, as Zod does', () => {
      const without = as45(z.object({ id: undefined as unknown as z.ZodType }));
      const schema = as45(z.object({ items: ids, without: without.optional() }));

      expect(schema.safeParse({ items: ['a'] }).success).toBe(true);
      expect(safeParseInput(schema, { items: listOf('a') }).success).toBe(true);
      const parse = (items: unknown[]) => () => safeParseInput(schema, { items, without: {} });
      expect(parse(listOf('a'))).toThrow('expected a Zod schema');
      expect(parse(['a'])).toThrow('expected a Zod schema');
    });
  });

  it.each<[string, z.ZodType, unknown, boolean]>([
    [
      'a union whose options have failed checks and unknown keys, in an intersection',
      z.intersection(
        z.union([z.strictObject({ id: z.string() }), z.object({ id: z.string(), tags: z.array(z.string().min(2)) })]),
        z.looseObject({}),
      ),
      { id: 'a', tags: listOf('') },
      false,
    ],
    ['a union with one list that fits', z.union([z.array(z.number()), ids]), listOf('a'), true],
    ['a catch', z.object({ tags: z.array(z.number()).catch([]) }), { tags: listOf('a') }, true],
    [
      'an option of a union with a wrong field after a missing one, whose problem Zod drops',
      z.union([
        z.object({ a: ids.optional().refine((a) => a !== undefined), id: z.string().min(2) }),
        z.object({ b: ids }),
      ]),
      { id: 'a' },
      false,
    ],
    ['a wrong value of the host for a missing one', ids.prefault([1] as never).optional(), undefined, true],
    ['a list in an object that lacks it', z.object({ tags: z.preprocess(() => listOf(1), ids).optional() }), {}, true],
  ])('decides as the schema itself on %s', async (_name, schema, value, fits) => {
    const padded = z.object({ padding: z.array(z.string()), value: schema });
    const input = { padding: listOf('a'), value };
    const plain = padded.safeParse(input);

    for (const parsed of [safeParseInput(padded, input), await safeParseInputAsync(padded, input)]) {
      expect(parsed.success).toBe(fits);
      expect(parsed.data).toEqual(plain.data);
    }
    expect(plain.success).toBe(fits);
  });

  it('names the first problem of a tree without lists', () => {
    const node: z.ZodType = z.object({
      id: z.string(),
      get left() {
        return z.optional(node);
      },
      get right() {
        return z.lazy(() => node).optional();
      },
    });
    const treeOf = (depth: number): object =>
      depth === 0 ? { id: 1 } : { id: 'a', left: treeOf(depth - 1), right: treeOf(depth - 1) };

    expect(messagesOf(node.safeParse(treeOf(11)))).toHaveLength(2_048);
    expect(messagesOf(safeParseInput(node, treeOf(11)))).toEqual([
      'Invalid input: expected string, received number',
      NOTE,
    ]);
  });

  it('lets a function of the host throw, also in an option that a union does not take', () => {
    const id = z.string().refine((value) => {
      if (value === 'throw') throw new Error('from the host');
      return true;
    });
    const schema = z.union([z.array(z.object({ id })), z.array(z.object({ id: z.any() }))]);

    expect(() => safeParseInput(schema, [{ id: 1 }, { id: 'throw' }, ...listOf({ id: 'a' })])).toThrow('from the host');
    expect(safeParseInput(schema, [{ id: 1 }, ...listOf({ id: 'a' })]).success).toBe(true);
  });

  it('lets a function of the host throw in an option that starts to read after a promise', async () => {
    const id = z.string().refine((value) => {
      if (value === 'throw') throw new Error('from the host');
      return true;
    });
    const later = z.array(z.any()).transform(async (list) => list);
    const schema = z.union([later.pipe(z.array(id)), z.any().refine(async () => true)]);

    await expect(safeParseInputAsync(schema, [1, 'throw', ...listOf('a')])).rejects.toThrow('from the host');
    expect((await safeParseInputAsync(schema, [1, ...listOf('a')])).success).toBe(true);
  });

  it('throws as the schema itself for two sides that Zod cannot merge, also within a catch', () => {
    const texts = z.preprocess((value) => new Set(value as string[]), z.set(z.string().min(2)));
    const schema = z.object({ padding: ids, value: z.intersection(z.array(texts), z.array(z.any())).catch([]) });
    const input = { padding: listOf('a'), value: [['a', 'aa']] };

    expect(() => schema.safeParse(input)).toThrow('Unmergable intersection');
    expect(() => safeParseInput(schema, input)).toThrow('Unmergable intersection');
  });

  it.each<[string, z.ZodType, unknown]>([
    // Zod's union takes a value without the problems that a pipe hands on with it
    [
      'a pipe from one schema to another',
      z.array(z.strictObject({ id: z.string() })).pipe(z.any().or(ids)),
      [{ id: 'a', more: 1 }],
    ],
    [
      'sets with an unknown key on both sides of an intersection, which a second item of one side has',
      z.intersection(sizeOf({ a: z.any().optional() }), sizeOf({})).catch(0),
      [{ a: 1 }, { b: 1 }],
    ],
  ])('gives the answer of the schema itself for %s', (_name, value, input) => {
    const schema = z.object({ padding: ids, value });
    const padded = { padding: listOf('a'), value: input };
    const [plain, parsed] = [schema.safeParse(padded), safeParseInput(schema, padded)];

    expect(parsed.success).toBe(plain.success);
    expect(parsed.data).toEqual(plain.data);
  });

  it('uses a recursive schema itself where a part of it is not copied, as Zod remembers its data', () => {
    const count = jest.fn((value: unknown) => value);
    const node: z.ZodType = z.object({
      name: z.string().transform(count),
      get next() {
        return z.optional(node);
      },
    });
    const schema = z.object({
      padding: ids,
      value: z.intersection(
        node.catch(() => 'caught'),
        node,
      ),
    });

    expect(safeParseInput(schema, { padding: listOf('a'), value: { name: 'b' } }).success).toBe(true);
    expect(count).toHaveBeenCalledTimes(1);
  });

  describe('gives the answer of the schema itself where the host sees the problems, with', () => {
    const words = z.array(z.string().min(2));
    const rows = z.array(z.strictObject({ id: z.string() }));
    const upTo = (count: number) => (ctx: { issues: unknown[] }) => {
      if (ctx.issues.length <= count) ctx.issues.length = 0;
    };
    const clear = upTo(Infinity);
    /** A list class that changes what a list of Zod gives. */
    const listClass = (name: string, change: (list: z.core.ParsePayload<unknown[]>) => void) =>
      z.core.$constructor(name, (schema: z.ZodArray<z.ZodType>, def: z.core.$ZodArrayDef<z.ZodType>) => {
        z.ZodArray.init(schema, def);
        const { parse } = schema._zod;
        schema._zod.parse = (payload, ctx) => {
          const list = parse(payload, ctx) as z.core.ParsePayload<unknown[]>;
          if (Array.isArray(list.value)) change(list);
          return list;
        };
      });
    const LenientList = listClass('LenientList', (list) => {
      const wrong = new Set(list.issues.map(({ path }) => path?.[0]));
      list.value = list.value.filter((_item, i) => !wrong.has(i));
      list.issues.length = 0;
    });
    /** Refuses a single wrong item only. */
    const ZodStrangeList = listClass('ZodStrangeList', ({ issues }) => {
      if (issues.length > 1) issues.length = 0;
    });
    /** A list whose own function takes a single problem away. */
    const replacing = (name: 'run' | 'parse', schema: z.ZodType) => {
      schema.safeParse([]);
      const { [name]: own } = schema._zod;
      schema._zod[name] = (payload, ctx) => {
        const list = own(payload, ctx) as z.core.ParsePayload;
        upTo(1)(list);
        return list;
      };
      return schema;
    };

    it.each<[string, () => z.ZodType, unknown[]]>([
      ['a check that takes one problem away', () => words.check(upTo(1)), ['ab', 'a', 'cd', 'b']],
      ['a check that takes all problems away', () => words.check(clear), ['ab', 'a', 'cd', 'b']],
      ['a check that counts them', () => words.superRefine((_list, ctx) => upTo(1)(ctx)), ['a', 'b']],
      ['the condition of a refine', () => words.refine(() => true, { when: (ctx) => (clear(ctx), true) }), ['a', 'b']],
      [
        'the condition of a size',
        () => words.min(1, { when: (ctx: { issues: unknown[] }) => (clear(ctx), true) } as object),
        ['a', 'b'],
      ],
      ['a transform that gets them', () => rows.transform((list, ctx) => (clear(ctx), list)), [{ id: 'a', more: 1 }]],
      [
        'a transform that gets them, with a default value',
        () => rows.transform((list, ctx = { issues: [] } as never) => (clear(ctx), list)),
        [{ id: 'a', more: 1 }],
      ],
      ['a class of its own', () => new LenientList({ type: 'array', element: z.number() }), [1, 'a', 2, 'b', 3]],
      ['one named as if it was of Zod', () => new ZodStrangeList({ type: 'array', element: z.number() }), ['a', 'b']],
      ['a run of its own', () => replacing('run', z.array(z.string())), ['a', 1]],
      ['a parse of its own', () => replacing('parse', z.array(z.string()).min(1)), ['a', 1]],
    ])('%s', (_name, listOfHost, value) => {
      const schemas = [listOfHost(), listOfHost().or(z.null()), listOfHost().catch('caught')];
      for (const list of schemas) {
        const schema = z.object({ padding: ids, list });
        const input = { padding: listOf('a'), list: value };
        const [plain, parsed] = [schema.safeParse(input), safeParseInput(schema, input)];

        expect(parsed.success).toBe(plain.success);
        expect(parsed.data).toEqual(plain.data);
      }
    });

    it('nothing left out beside it', () => {
      const schema = z.object({ checked: words.check(() => undefined), list: ids });

      expect(messagesOf(safeParseInput(schema, { checked: [], list: listOf(1) }))).toHaveLength(2);
    });
  });

  it('takes a list of strict rows through a pipe, and drops their unknown keys as Zod does', () => {
    const rows = Array.from({ length: 5_000 }, () => ({ id: 'ab', more: 1 }));
    const data = rows.map(({ id }) => ({ id }));
    const other: z.ZodType<unknown, { id: string }[]> = z.union([z.array(z.number()), z.array(z.any())]) as never;
    const piped = z.array(z.strictObject({ id: z.string() })).pipe(other);

    expect(piped.safeParse(rows).data).toEqual(data);
    expect(safeParseInput(piped, rows).data).toEqual(data);
    expect(safeParseInput(piped.or(z.any()), rows).data).toEqual(data);
    expect(messagesOf(safeParseInput(piped, listOf('no row')))).toHaveLength(2);
  });

  describe('a function of the host that gets the problems', () => {
    const forgive = jest.fn((_value: unknown, ctx: { issues: unknown[] }) => void (ctx.issues.length = 0));
    const short = z.string().min(2);
    /** Beside a list that makes the value large. */
    const parse = (part: z.ZodType, value: unknown) =>
      safeParseInput(z.object({ items: ids, part }), { items: listOf('a'), part: value });

    beforeEach(() => forgive.mockClear());

    it.each<[string, z.ZodType, (item: unknown) => unknown]>([
      ['superRefine()', z.object({ ids }).superRefine(forgive), (item) => ({ ids: listOf(item) })],
      ['check()', ids.check((ctx) => forgive(ctx.value, ctx)), listOf],
      ['a transform', ids.transform((list, ctx) => forgive(list, ctx as never)), listOf],
      ['superRefine() in an option of a union', ids.superRefine(forgive).or(z.null()), listOf],
    ])('is not called after a wrong type, which is the only problem named: %s', (_name, part, valueOf) => {
      expect(parse(part, valueOf('a')).success).toBe(true);
      expect(forgive).toHaveBeenCalledTimes(1);
      expect(messagesOf(parse(part, valueOf(1)))).toHaveLength(2);
      expect(forgive).toHaveBeenCalledTimes(1);
    });

    it('gets up to 4,000 problems, at every depth, and is not called with more', async () => {
      const schema = z.object({ items: ids, more: z.object({ ids: z.array(short) }) }).superRefine(forgive);
      const valueOf = (count: number) => ({ items: listOf('a'), more: { ids: Array(count).fill('b') } });

      expect(safeParseInput(schema, valueOf(4_000)).data).toEqual(valueOf(4_000));
      expect((await safeParseInputAsync(schema, valueOf(4_000))).success).toBe(true);
      expect(forgive).toHaveBeenCalledTimes(2);

      expect(messagesOf(safeParseInput(schema, valueOf(5_000)))).toHaveLength(4_001);
      expect((await safeParseInputAsync(schema, valueOf(5_000))).success).toBe(false);
      expect(forgive).toHaveBeenCalledTimes(2);
    });

    it('gets up to 4,000 problems of both sides of an intersection', async () => {
      const [left, right] = [z.object({ one: z.array(short) }), z.object({ two: z.array(short) })];
      const schema = z.intersection(left, right).superRefine(forgive);
      const valueOf = (count: number) => ({ one: Array(2_000).fill('b'), two: Array(count).fill('b') });

      for (const parseOf of [safeParseInput, safeParseInputAsync]) {
        forgive.mockClear();
        expect((await parseOf(schema, valueOf(2_000))).success).toBe(true);
        // Each value has its own count
        expect((await parseOf(z.array(schema), [valueOf(100), valueOf(100)])).success).toBe(true);
        expect(forgive).toHaveBeenCalledTimes(3);
        expect((await parseOf(schema, valueOf(2_001))).success).toBe(false);
        expect(forgive).toHaveBeenCalledTimes(3);
      }
    });

    it('gets the problems that functions add to the items among these, but not those added to the value itself', () => {
      const add = (count: number) => (_value: unknown, ctx: z.RefinementCtx) => {
        for (let i = 0; i < count; i++) ctx.addIssue({ code: 'custom', message: 'added' });
      };
      const texts = listOf('a');

      expect(safeParseInput(ids.superRefine(add(COUNT)).superRefine(forgive), texts).success).toBe(true);
      expect(forgive).toHaveBeenCalledTimes(1);
      expect(safeParseInput(z.array(z.string().superRefine(add(1))).superRefine(forgive), texts).success).toBe(false);
      expect(forgive).toHaveBeenCalledTimes(1);
    });

    it('gets them all in an option of a union or in a catch', () => {
      const [checked, texts] = [z.array(short).superRefine(forgive), Array(5_000).fill('a')];

      for (const schema of [
        checked.or(z.null()),
        checked.or(z.array(z.string()).transform((list) => list.length)),
        checked.catch([]),
      ]) {
        forgive.mockClear();
        expect(safeParseInput(schema, texts).data).toEqual(texts);
        expect(forgive).toHaveBeenCalledTimes(1);
      }
    });

    it('gives the function of a catch the first ones only, also where another function got them all', () => {
      const count = jest.fn(({ issues }: { issues: unknown[] }) => issues.length);
      const schema = z
        .array(short)
        .superRefine(() => undefined)
        .catch((ctx) => [String(count(ctx))]);

      expect(safeParseInput(schema, Array(5_000).fill('a')).data).toEqual(['4000']);
      expect(count).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['zod', z],
      ['lazy-zod', lazyZ as unknown as typeof z],
    ])('can compare the schema of a problem with its own, with the z of %s', async (_name, from) => {
      const without = (name: 'inst' | 'schema', schemaOf: () => unknown) =>
        ((ctx: { issues: { inst?: unknown; schema?: unknown }[] }) => {
          ctx.issues = ctx.issues.filter((issue) => issue[name] !== schemaOf());
        }) as never;
      const plainRow = from.strictObject({ id: from.string() });
      const row = plainRow.refine(({ id }) => id !== 'x').check(() => undefined);
      const own: z.ZodType = from.strictObject({ items: ids }).check(without('inst', () => own));
      const second: z.ZodType = from
        .strictObject({ items: ids, row: z.any() })
        .refine(() => false)
        .check(without('schema', () => second));
      const late: z.ZodType = from
        .strictObject({ items: ids, row: row.refine(async () => true) })
        .check(without('inst', () => late));
      const isTaken = async (schema: z.ZodType, value: object) => {
        const large = { items: listOf('a'), ...value };
        return [(await schema.safeParseAsync(large)).success, (await safeParseInputAsync(schema, large)).success];
      };
      const beside = (part: z.ZodType) => from.strictObject({ items: ids, row: part });

      expect(await isTaken(beside(row).check(without('inst', () => row)), { row: { id: 'a', more: 1 } })).toEqual([
        true,
        true,
      ]);
      expect(await isTaken(beside(row).check(without('schema', () => row)), { row: { id: 'x' } })).toEqual([
        true,
        true,
      ]);
      expect(await isTaken(own, { more: 1 })).toEqual([true, true]);
      expect(await isTaken(second, { row: {} })).toEqual([true, true]);
      expect(await isTaken(late, { row: { id: 'a' }, more: 1 })).toEqual([true, true]);
      // A schema of lazy-zod is not the one that Zod names
      const [isIt, isItHere] = await isTaken(beside(plainRow).check(without('inst', () => plainRow)), {
        row: { id: 'a', more: 1 },
      });
      expect(isItHere).toBe(isIt);

      const named: z.ZodType = from
        .strictObject({}, { error: (issue) => (issue.inst === named ? 'a wrong row' : 'another') })
        .check(() => undefined);
      expect(messagesOf(safeParseInput(beside(named), { items: listOf('a'), row: { more: 1 } }))).toEqual([
        'a wrong row',
        NOTE,
      ]);
    });

    describe('can compare it in the last of several async functions', () => {
      type Context = { issues: { schema?: unknown }[] };
      const wait = async (turns: number) => {
        for (let i = 0; i < turns; i++) await null;
      };
      /** Whether Zod and the helper take a value for which each function but the last adds a problem after its turns. */
      const isTaken = async (turns: number[], last: (ctx: Context, own: z.ZodType) => void, first?: z.ZodType) => {
        const own: z.ZodType = turns.reduce<z.ZodType>(
          (schema, count, index) =>
            schema.superRefine(async (_value, ctx) => {
              await wait(count);
              if (index < turns.length - 1) ctx.addIssue({ code: 'custom', message: 'x' });
              else last(ctx as unknown as Context, own);
            }),
          first ?? z.array(z.string()),
        );
        const [schema, value] = [z.object({ items: ids, own }), { items: listOf('a'), own: [] }];
        return [(await schema.safeParseAsync(value)).success, (await safeParseInputAsync(schema, value)).success];
      };
      const forgiveIfOwn = (ctx: Context, own: z.ZodType) => {
        if (ctx.issues.some(({ schema }) => schema === own)) ctx.issues.length = 0;
      };
      const dropOwn = (ctx: Context, own: z.ZodType) => {
        ctx.issues = ctx.issues.filter(({ schema }) => schema !== own);
      };

      it('once Zod has named it, and not before', async () => {
        expect(await isTaken([0, 5], forgiveIfOwn)).toEqual([true, true]);
        expect(await isTaken([2, 0, 2], forgiveIfOwn)).toEqual([false, false]);
      });

      it('wherever a problem comes between the end of a function and its name', async () => {
        for (let order = 0; order < 25; order++) {
          expect(await isTaken([order % 5, Math.floor(order / 5), 12], dropOwn)).toEqual([true, true]);
        }
      });

      it('also where a function puts another list in the place of the first', async () => {
        const replacing = z.array(z.string()).superRefine(async (_value, ctx) => {
          await wait(1);
          const payload = ctx as unknown as Context;
          payload.issues = [...payload.issues];
        });

        for (let order = 0; order < 25; order++) {
          expect(await isTaken([order % 5, Math.floor(order / 5), 12], dropOwn, replacing)).toEqual([true, true]);
        }
      });

      it('beside a problem that Zod drops', async () => {
        const own: z.ZodType = ids
          .superRefine(async (_value, ctx) => {
            await null;
            ctx.addIssue({ code: 'custom', message: 'x' });
          })
          .superRefine(async (_value, ctx) => {
            await wait(12);
            forgiveIfOwn(ctx as unknown as Context, own);
          });
        const strict = (key: string) => z.strictObject({ [key]: z.string() });
        const parts: [z.ZodType, object][] = [
          [ids.or(z.any()), { part: [1] }],
          [z.preprocess(() => [1], ids.optional()), {}],
          [strict('a').and(strict('b')), { part: { a: 'a', b: 'b' } }],
        ];

        for (const [part, value] of parts) {
          const schema = z.object({ items: ids, part, own });
          const input = { items: listOf('a'), own: [], ...value };
          expect((await schema.safeParseAsync(input)).success).toBe(true);
          expect((await safeParseInputAsync(schema, input)).success).toBe(true);
        }
      });

      it('after an async refine()', async () => {
        const refined = z.array(z.string()).refine(async () => false);

        expect(await isTaken([9], dropOwn, refined)).toEqual([true, true]);
      });
    });

    it('gets up to 4,000 problems with those of missing fields, but without those of optional ones', () => {
      const isTaken = (missing: number, field: z.ZodType) => {
        const fields = Object.fromEntries(Array.from({ length: missing }, (_, i) => [`f${i}`, field]));
        const schema = z.object({ items: ids, ...fields, id: short }).superRefine(forgive);
        return safeParseInput(schema, { items: listOf('a'), id: 'a' }).success;
      };

      const text = z.coerce.string().min(20);
      expect([isTaken(3_999, text), isTaken(4_000, text)]).toEqual([true, false]);
      expect(
        isTaken(
          4_001,
          z
            .string()
            .optional()
            .refine(() => false),
        ),
      ).toBe(true);
    });

    it('gets up to 4,000 problems of an object with async and other fields', async () => {
      const text = z.string().min(3);
      const isTaken = async (count: number) => {
        const names = Array.from({ length: count }, (_, i) => `f${i}`);
        const shape = Object.fromEntries(names.map((name, i) => [name, i % 2 ? text : text.refine(async () => true)]));
        const value = Object.fromEntries(names.map((name) => [name, 'a']));
        return (
          await safeParseInputAsync(z.object({ ...shape, items: ids }).superRefine(forgive), {
            ...value,
            items: listOf('a'),
          })
        ).success;
      };

      expect([await isTaken(4_000), await isTaken(4_001)]).toEqual([true, false]);
    });

    it('gets the problems of an option only if Zod takes them from the union', () => {
      const [texts, id] = [Array(5_000).fill('a'), z.object({ id: short })];
      const schema = z.union([id.extend({ texts: z.array(short) }), id]).superRefine(forgive);

      expect(schema.safeParse({ id: 'a', texts }).success).toBe(false);
      expect(safeParseInput(schema, { id: 'a', texts }).success).toBe(false);
    });

    it('gets up to 4,000 unknown keys in a transform', () => {
      const rows = z.array(z.strictObject({ id: z.string() })).transform((list, ctx) => forgive(list, ctx as never));
      const valueOf = (count: number) => Array.from({ length: count }, () => ({ id: 'ab', more: 1 }));

      expect(safeParseInput(z.object({ items: ids, rows }), { items: listOf('a'), rows: valueOf(4_000) }).success).toBe(
        true,
      );
      expect(messagesOf(safeParseInput(rows, valueOf(5_000)))).toHaveLength(4_001);
      expect(forgive).toHaveBeenCalledTimes(1);
    });

    it('leaves the short answer to a transform that comes after a pipe', () => {
      expect(messagesOf(safeParseInput(z.array(short).transform(forgive), listOf('a')))).toHaveLength(2);
      expect(forgive).not.toHaveBeenCalled();
    });

    it('gets those of its own part of a value only', () => {
      const rows = z.array(z.object({ id: short }).superRefine(forgive));

      expect(safeParseInput(rows, Array(5_000).fill({ id: 'a' })).success).toBe(true);
      expect(forgive).toHaveBeenCalledTimes(5_000);
    });

    it('gets all that come after a promise', async () => {
      const items = z.array(short.refine(async () => true));
      const count = jest.fn();
      const later = z
        .preprocess(async (value) => value, z.array(short))
        .superRefine((_list, ctx) => count(ctx.issues.length));

      await safeParseInputAsync(z.object({ items, later }), { items: listOf('ab'), later: ['a', 'b', 'c'] });
      expect(count.mock.calls).toEqual([[3]]);
    });

    it('gets the same of a recursive part, wherever that is read first', () => {
      const node: z.ZodType = z.object({
        words: z.array(short),
        get next() {
          return z.optional(node);
        },
      });
      const single = jest.fn((_value: unknown, ctx: { issues: unknown[] }) => {
        if (ctx.issues.length === 1) ctx.issues.length = 0;
      });
      const part = z.union([z.object({ node, id: z.string() }), z.object({ node }).superRefine(single)]);

      expect(parse(part, { node: { words: ['a', 'b'] } }).success).toBe(false);
      expect(single).toHaveBeenCalledTimes(1);
      expect(parse(part, { node: { words: ['a'] } }).success).toBe(true);
    });
  });

  describe('a schema of z.fromJSONSchema()', () => {
    const unique = z.fromJSONSchema({ type: 'array', uniqueItems: true });
    const names = z.fromJSONSchema({ type: 'object', propertyNames: { maxLength: 9 }, minProperties: 1 });
    const longNames = Object.fromEntries(listOf(1).map((value, index) => [`a long name ${index}`, value]));

    it.each<[string, z.ZodType, unknown]>([
      ['repeated texts', unique, listOf('a')],
      ['repeated objects, whose keys have another order', unique, [{ a: 1, b: [2] }, { b: [2], a: 1 }, ...listOf(1)]],
      ['zeros of both signs', unique, [0, -0, ...listOf(1)]],
      ['nested lists', unique, [[1, [2]], [1, 2], [1, [2]], ...listOf(1)]],
      ['wrong names', names, longNames],
      ['wrong names beside another option', names.or(z.string()), longNames],
    ])('names the first problem that Zod names: %s', (_name, schema, value) => {
      const [plain, parsed] = [schema.safeParse(value).error?.issues, safeParseInput(schema, value).error?.issues];

      expect(parsed).toHaveLength(2);
      const [first] = plain ?? [];
      const [named] = parsed ?? [];
      if (first?.code === 'invalid_union') expect(named).toMatchObject({ code: 'invalid_union', path: [] });
      else expect(named).toEqual(first);
    });

    it('names a wrong item of a list without repeated ones', () => {
      const texts = z.fromJSONSchema({ type: 'array', items: { type: 'string' }, uniqueItems: true });
      const numbers = Array.from({ length: COUNT }, (_, index) => index);

      expect(messagesOf(safeParseInput(texts, numbers))).toEqual([wrongText, NOTE]);
    });

    it('takes a value that fits', () => {
      const different = listOf('a').map((_id, index) => ({ index, text: `${index}` }));

      expect(safeParseInput(unique, [1, '1', [1], { a: 1 }, ...different]).success).toBe(true);
      expect(safeParseInput(names, recordOf(1)).data).toEqual(recordOf(1));
      expect(safeParseInput(z.object({ names: names.catch({}) }), { names: longNames }).data).toEqual({ names: {} });
    });

    it('gives a function of the host up to 4,000 problems', () => {
      const forgive = jest.fn((_value: unknown, ctx: { issues: unknown[] }) => void (ctx.issues.length = 0));
      const schema = z.object({ items: ids, unique }).superRefine(forgive);

      expect(safeParseInput(schema, { items: listOf('a'), unique: Array(4_001).fill(1) }).success).toBe(true);
      expect(safeParseInput(schema, { items: listOf('a'), unique: Array(4_002).fill(1) }).success).toBe(false);
      const set = z.preprocess((lists) => new Set(lists as unknown[]), z.set(unique)).superRefine(forgive);
      expect(safeParseInput(set, [Array(4_002).fill(1)]).success).toBe(false);
      expect(forgive).toHaveBeenCalledTimes(1);
    });
  });

  it('names the first problem for a schema of zod/mini', () => {
    const schema = mini.object({ ids: mini.array(mini.string()) }) as unknown as z.ZodType;

    expect(messagesOf(safeParseInput(schema, { ids: listOf(1) }))).toHaveLength(2);
    expect(safeParseInput(schema, { ids: listOf('a') }).success).toBe(true);
  });

  describe('a record with a rule for its keys', () => {
    const named = (key: RegExp, value: z.ZodType = z.number()) => z.record(z.string().regex(key), value);
    const wrongKeys = recordOf(1);

    it.each<[string, z.ZodType, number]>([
      ['a record', named(/^a/), 2],
      ['one whose keys are numbers', z.record(z.number(), z.number()), 2],
      ['a union of two', named(/^a/).or(named(/^b/)), 2],
    ])('names the first wrong key of %s', (_name, schema, problems) => {
      const values = Object.fromEntries(Object.keys(wrongKeys).map((_key, i) => [`${i}.`, 1]));

      for (const value of [wrongKeys, values]) {
        const parsed = safeParseInput(schema, value);
        expect(parsed.error?.issues[0].code).toBe(schema.safeParse(value).error?.issues[0].code);
        expect(messagesOf(parsed)).toHaveLength(problems);
      }
    });

    it('tries a key as a number', () => {
      const numbers = z.record(z.number(), z.number()).or(z.null());
      const byIndex = Object.fromEntries(listOf(1).map((value, i) => [i, value]));

      expect(safeParseInput(numbers, byIndex).data).toEqual(byIndex);
      expect(safeParseInput(numbers, { ...byIndex, a: 1 }).success).toBe(false);
    });

    it('takes every key of a loose record, and reads its values once', () => {
      const seen: unknown[] = [];
      const loose = z.looseRecord(
        z.string().regex(/^a/),
        z.any().refine((given) => (seen.push(given), true)),
      );

      expect(safeParseInput(loose, { a: 'right', ...wrongKeys }).data).toEqual({ a: 'right', ...wrongKeys });
      expect(seen).toEqual(['right']);
    });

    it('gives the host no value of a wrong key', () => {
      const seen: unknown[] = [];
      const value = z.any().refine((given) => (seen.push(given), true));
      const schema = named(/^a/, value).or(z.record(z.string(), z.any()));

      expect(safeParseInput(schema, { a: 'right', ...recordOf('wrong') }).success).toBe(true);
      expect(seen).toEqual(['right']);
    });
  });

  describe('an intersection', () => {
    const base = z.object({ id: z.string(), rows: ids });
    const more = z.object({ note: z.string().optional() }).loose();

    it('names the first problems if both sides are plain objects', () => {
      const closed = z.intersection(z.intersection(base, more), z.record(z.string(), z.any()));

      expect(messagesOf(safeParseInput(closed, { id: 'a', rows: listOf(1) }))).toHaveLength(2);
      expect(safeParseInput(closed, { id: 'a', rows: listOf('a'), other: 1 }).data).toEqual(
        closed.parse({ id: 'a', rows: listOf('a'), other: 1 }),
      );
    });

    const node: z.ZodType = z.looseObject({
      note: z.string().min(2).optional(),
      get child() {
        return z.optional(node);
      },
    });
    const another: z.ZodType = z.looseObject({
      get child() {
        return z.optional(another);
      },
      note: z.string().transform(String).optional(),
    });
    let made = 0;
    const endless = (): z.ZodType => {
      made++;
      return z.looseObject({
        get child() {
          return z.optional(endless());
        },
      });
    };
    const nested: z.ZodType = z.looseObject({
      note: z.string().min(2).optional(),
      get child() {
        return z.optional(nested.and(z.looseObject({ id: z.string().optional() })));
      },
    });

    it.each<[string, z.ZodType]>([
      ['a getter', node],
      ['a getter with another intersection', nested],
      ['a z.lazy()', z.lazy(() => node)],
      ['a z.lazy() in a list', z.looseObject({ child: z.looseObject({ children: z.array(z.lazy(() => node)) }) })],
      ['any JSON', z.json()],
    ])('names the first problems if a side leads back to itself by %s', (_what, side) => {
      const values = [
        { id: 'a', child: { note: 'ab', child: { children: [{}], note: 'cd' } } },
        { id: 'a', child: { note: 'a', children: [{ note: 'b' }, { note: 'c' }] } },
        { id: 'a', child: 1 },
      ];
      const schemas: z.ZodType[] = [z.intersection(base, side), z.intersection(z.intersection(side, more), side)];
      for (const schema of schemas) {
        for (const value of values) {
          const whole = { ...value, rows: listOf('a') };
          const expected = schema.safeParse(whole);
          const parsed = safeParseInput(schema, whole);
          expect(parsed.data).toEqual(expected.data);
          expect(messagesOf(parsed)?.slice(0, -1)).toEqual(messagesOf(expected));
        }
      }
      const parsed = safeParseInput(z.intersection(base, side), { id: 'a', rows: listOf(1), child: {} });
      expect(messagesOf(parsed)?.at(-1)).toBe(NOTE);
      expect(messagesOf(parsed)?.length).toBeLessThan(5);
    });

    it.each<[string, z.ZodType]>([
      ['a z.lazy() with a transform', z.looseObject({ child: z.lazy(() => z.string().transform(String)).optional() })],
      ['a rule for the keys', z.record(z.string().regex(/^[a-z]+$/), z.any())],
      ['a transform', z.looseObject({ note: z.string().transform(String).optional() })],
      ['a map', z.looseObject({ map: z.map(z.string(), z.string()).optional() })],
      ['a part that leads back, and a transform', another],
      ['a part that is a new one each time', endless()],
    ])('is parsed with the schema itself if a side has %s', (_what, side) => {
      for (const schema of [z.intersection(base, side), z.intersection(z.intersection(side, more), base)]) {
        expect(messagesOf(safeParseInput(schema, { id: 'a', rows: listOf(1) }))?.length).toBeGreaterThan(4_000);
      }
      // It does not look for the end of a schema without one
      expect(made).toBeLessThan(5_000);
    });
  });

  it('gives the function of a catch the first 4,000 problems, as Zod does', async () => {
    const problems = jest.fn((ctx: { error: { issues: unknown[] } }) => ctx.error.issues);
    const row = z.union([z.string().min(2), z.strictObject({ id: z.number() }), z.record(z.string().max(2), z.any())]);
    const rows = z.array(row).catch(problems as never);
    const lengths = z.record(z.string().max(4), z.number()).catch(problems as never);
    const unique = (z.fromJSONSchema({ type: 'array', uniqueItems: true }) as z.ZodType).catch(problems);
    const schema = z.object({ items: ids, rows, lengths, unique });
    const valueOf = (count: number) => ({
      items: listOf('a'),
      rows: Array.from({ length: count }, (_, index) => ['b', { id: 'a', more: 1 }, { long: 1 }, 1][index % 4]),
      lengths: Object.fromEntries(Array.from({ length: count }, (_, index) => [`key${index}`, index % 2 ? 1 : 'a'])),
      unique: Array(count + 1).fill('a'),
    });

    for (const parseOf of [safeParseInput, safeParseInputAsync]) {
      const value = valueOf(4_000);
      expect((await parseOf(schema, value)).data).toEqual(schema.safeParse(value).data);
      problems.mockClear();
      const { data } = await parseOf(schema, valueOf(COUNT));
      expect(problems).toHaveBeenCalledTimes(3);
      for (const key of ['rows', 'lengths', 'unique'] as const) {
        const seen = (data as unknown as Record<string, unknown[]>)[key].length;
        expect([key, seen >= 4_000 && seen < COUNT]).toEqual([key, true]);
      }
    }
  });

  it('calls the function of a catch once for each value it replaces, whether or not it takes the problems', () => {
    const next = jest.fn(() => 0);
    const row = z.object({ tags: z.array(z.string()).catch(() => [`${next()}`]) });
    const schema = z.array(row).superRefine(() => undefined);

    const rows = [{ tags: ['a'] }, { tags: listOf(1) }, { tags: 1 }, { tags: [1, 'a'] }];
    expect(safeParseInput(schema, rows).data).toEqual([{ tags: ['a'] }, ...Array(3).fill({ tags: ['0'] })]);
    expect(next).toHaveBeenCalledTimes(3);
  });

  it.each<[string, (seen: (value: unknown) => boolean) => z.ZodType, unknown[]]>([
    ['a check, after a failed check', (seen) => z.array(z.string().min(2)).refine(seen), ['a', 1]],
    [
      'a transform, after an unknown key',
      (seen) => z.array(z.strictObject({ id: z.string().min(2) }).or(z.string())).transform((rows) => seen(rows)),
      [{ id: 'ab', more: 1 }, { id: 'a' }],
    ],
  ])('a problem that comes later in the option of a union stops %s', (_name, optionOf, [first, later]) => {
    const seen = jest.fn(() => true);
    const schema = z.union([optionOf(seen), z.array(z.any())]);

    expect(safeParseInput(schema, [first, ...listOf('ab')]).success).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(safeParseInput(schema, [first, later, ...listOf('ab')]).success).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('gives a map one object for a key and a value that are one, where both have the same recursive schema', () => {
    const node = z.object({
      id: z.string(),
      get next() {
        return node.optional();
      },
    });
    const isSame = z
      .preprocess((value) => new Map([[value, value]]), z.map(node, node))
      .transform((map) => [...map].map(([key, value]) => Object.is(key, value)));
    const schema = z.object({ items: ids, isSame });

    expect(schema.parse({ items: listOf('a'), isSame: { id: 'a' } }).isSame).toEqual([true]);
    expect(safeParseInput(schema, { items: listOf('a'), isSame: { id: 'a' } }).data?.isSame).toEqual([true]);
  });

  it('merges what a recursive schema made of one value inside of a union and beside it', () => {
    const node: z.ZodType = z.object({
      tags: z.preprocess((value) => new Set(value as string[]), z.set(z.string())),
      get next() {
        return z.optional(node);
      },
    });
    const schema = z.object({ padding: ids, value: z.intersection(z.union([ids, node]), node) });

    expect(safeParseInput(schema, { padding: listOf('a'), value: { tags: ['b'] } }).data?.value).toEqual({
      tags: new Set(['b']),
    });
  });

  it('runs the functions of the host once if an option of a union is wrong or a catch gives its value', () => {
    const count = jest.fn((value: unknown) => value);
    const schema = z.object({
      tags: z.union([z.array(z.number()), ids]).transform(count),
      caught: z.array(z.number()).catch([]).transform(count),
    });

    expect(safeParseInput(schema, { tags: listOf('a'), caught: listOf('a') }).success).toBe(true);
    expect(count).toHaveBeenCalledTimes(2);
  });

  it('hands a transform a value that was read to its end only', () => {
    const given: unknown[] = [];
    const seen = <T>(value: T): T => (given.push(value), value);
    const row = z.strictObject({ id: z.string() });
    const lists = z.array(row).transform(seen);
    const records = z.object({ byName: z.record(z.string(), row) }).transform(seen);

    // A pipe can lose an unknown key on the way, so that one does not end the list
    for (const [wrong, count] of [
      [{ id: 'a', more: 1 }, 3],
      [{ id: 1 }, 2],
    ] as const) {
      expect(messagesOf(safeParseInput(lists, [wrong, ...listOf('no row')]))).toHaveLength(count);
      expect(messagesOf(safeParseInput(records, { byName: { wrong, ...recordOf('no row') } }))).toHaveLength(count);
    }
    expect(given).toEqual([]);

    // Zod itself goes on after an unknown key, which the other side of an intersection can take
    const sides = z.intersection(z.strictObject({ id: z.string() }).transform(seen), z.looseObject({ tags: ids }));
    expect(safeParseInput(sides, { id: 'a', tags: listOf('b') }).success).toBe(true);
    expect(given).toEqual([{ id: 'a' }]);
  });

  it('refuses a wrong item that stands before one Zod cannot merge', () => {
    const merged = z.intersection(z.string().default('a'), z.string().default('b'));
    const schema = z.array(z.object({ id: z.string(), merged }));

    expect(() => schema.safeParse([{ id: 1 }, { id: 'a' }])).toThrow('Unmergable intersection');
    expect(messagesOf(safeParseInput(schema, [{ id: 1, merged: 'c' }, ...listOf({ id: 'a' })]))).toEqual([
      'Invalid input: expected string, received number',
      NOTE,
    ]);
  });

  it('names the first problems of a list beside a transform that takes its object apart', () => {
    const schema = z.object({ id: z.string(), items: ids }).transform(({ id, ...rest }) => ({ key: id, ...rest }));

    expect(messagesOf(safeParseInput(schema, { id: 'a', items: listOf(1) }))).toHaveLength(2);
    expect(safeParseInput(schema, { id: 'a', items: listOf('b') }).data).toEqual({ key: 'a', items: listOf('b') });
  });

  it.each<[string, (node: z.ZodType) => z.ZodType, string]>([
    ['themselves', (node) => node, NOTE],
    ['in a list that the host checks', (node) => z.array(node).superRefine(() => undefined), NOTE],
    ['through a z.lazy()', (node) => z.lazy(() => node), NOTE],
    [
      'behind a getter in a list whose check has a condition of the host, by the schema itself',
      (node) =>
        z
          .array(
            z.object({
              get next() {
                return node;
              },
            }),
          )
          .refine(() => true, { when: () => true }),
      wrongText,
    ],
  ])('answers for an intersection whose parts share others: %s', (_name, partOf, last) => {
    let node: z.ZodType = z.object({ name: z.string().optional() });
    for (let level = 0; level < 8; level++) {
      const part = partOf(node).optional();
      node = z.object(Object.fromEntries('abcdefgh'.split('').map((key) => [key, part])));
    }
    const schema = z.object({ items: ids }).and(node);

    expect(safeParseInput(schema, { items: listOf('a') }).success).toBe(true);
    const problems = messagesOf(safeParseInput(schema, { items: listOf(1) }));
    expect([problems?.at(0), problems?.at(-1)]).toEqual([wrongText, last]);
  });

  it('works with another copy of Zod', () => {
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const other = (require('zod') as typeof import('zod')).z;
      expect(other.string).not.toBe(z.string);
      const record = other.record(other.string(), other.object({ id: other.string() }).loose());

      expect(messagesOf(safeParseInput(record as never, recordOf({ id: 1 })))).toHaveLength(2);
    });
  });

  it('uses a compiled schema itself, which names every problem', () => {
    const schemaOf = () => z.object({ items: ids });
    const [one, first] = [z.compile(schemaOf()), schemaOf()];
    expect(messagesOf(safeParseInput(one, { items: listOf(1) }))).toHaveLength(COUNT);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('zod/compile');
    try {
      for (const schema of [first, schemaOf()]) {
        expect(messagesOf(safeParseInput(schema, { items: listOf(1) }))).toHaveLength(COUNT);
        expect(safeParseInput(schema, { items: listOf('a') }).success).toBe(true);
      }
    } finally {
      Object.assign(z.config(), { postProcessor: undefined });
    }
  });
});
