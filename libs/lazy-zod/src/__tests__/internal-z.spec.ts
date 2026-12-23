import { z as realZ } from 'zod';

import { HEAVY_FACTORIES, LEAF_FACTORIES } from '../factories';
import { internalZ, toJSONSchema, z } from '../index';
import { LAZY_TARGET, type LazyZodSchema } from '../lazy-schema';
import { isLazy } from '../utils';

type Namespace = typeof realZ;

function targetOf(schema: unknown): LazyZodSchema {
  return (schema as Record<symbol, LazyZodSchema>)[LAZY_TARGET];
}

function isBuilt(schema: unknown): boolean {
  return targetOf(schema).isMaterialized;
}

enum Color {
  Red = 'red',
  Blue = 'blue',
}

class Widget {
  constructor(readonly id: string) {}
}

type FactoryCase = {
  factory: string;
  build: (Z: Namespace) => realZ.ZodType;
  valid: unknown[];
  invalid: unknown[];
};

const factoryCases: FactoryCase[] = [
  { factory: 'string', build: (Z) => Z.string().min(2), valid: ['ab'], invalid: ['a', 1, null] },
  { factory: 'number', build: (Z) => Z.number().positive(), valid: [1, 2.5], invalid: [0, '1', NaN] },
  { factory: 'int', build: (Z) => Z.int(), valid: [3], invalid: [1.5, '3'] },
  { factory: 'boolean', build: (Z) => Z.boolean(), valid: [true, false], invalid: ['true', 0] },
  { factory: 'bigint', build: (Z) => Z.bigint(), valid: [1n], invalid: [1] },
  { factory: 'symbol', build: (Z) => Z.symbol(), valid: [Symbol.for('a')], invalid: ['a'] },
  { factory: 'date', build: (Z) => Z.date(), valid: [new Date(0)], invalid: ['2020-01-01', new Date('x')] },
  { factory: 'undefined', build: (Z) => Z.undefined(), valid: [undefined], invalid: [null] },
  { factory: 'null', build: (Z) => Z.null(), valid: [null], invalid: [undefined] },
  { factory: 'void', build: (Z) => Z.void(), valid: [undefined], invalid: [0] },
  { factory: 'any', build: (Z) => Z.any(), valid: [1, 'x', null], invalid: [] },
  { factory: 'unknown', build: (Z) => Z.unknown(), valid: [1, undefined], invalid: [] },
  { factory: 'never', build: (Z) => Z.never(), valid: [], invalid: [1, undefined] },
  { factory: 'nan', build: (Z) => Z.nan(), valid: [NaN], invalid: [1] },
  { factory: 'literal', build: (Z) => Z.literal('on'), valid: ['on'], invalid: ['off'] },
  { factory: 'enum', build: (Z) => Z.enum(['a', 'b']), valid: ['a'], invalid: ['c', 1] },
  { factory: 'nativeEnum', build: (Z) => Z.nativeEnum(Color), valid: ['red'], invalid: ['green'] },
  { factory: 'url', build: (Z) => Z.url(), valid: ['https://example.com'], invalid: ['not a url'] },
  { factory: 'email', build: (Z) => Z.email(), valid: ['a@b.co'], invalid: ['a@'] },
  { factory: 'uuid', build: (Z) => Z.uuid(), valid: ['123e4567-e89b-42d3-a456-426614174000'], invalid: ['123'] },
  { factory: 'array', build: (Z) => Z.array(Z.string()).max(2), valid: [[], ['a']], invalid: [['a', 'b', 'c'], [1]] },
  { factory: 'set', build: (Z) => Z.set(Z.number()), valid: [new Set([1])], invalid: [new Set(['a']), [1]] },
  {
    factory: 'map',
    build: (Z) => Z.map(Z.string(), Z.number()),
    valid: [new Map([['a', 1]])],
    invalid: [new Map([['a', 'b']])],
  },
  {
    factory: 'partialRecord',
    build: (Z) => Z.partialRecord(Z.enum(['a', 'b']), Z.number()),
    valid: [{}, { a: 1 }],
    invalid: [{ c: 1 }, { a: 'x' }],
  },
  { factory: 'optional', build: (Z) => Z.optional(Z.string()), valid: [undefined, 'x'], invalid: [1] },
  { factory: 'nullable', build: (Z) => Z.nullable(Z.string()), valid: [null, 'x'], invalid: [undefined] },
  { factory: 'lazy', build: (Z) => Z.lazy(() => Z.string()), valid: ['x'], invalid: [1] },
  { factory: 'function', build: (Z) => Z.function(), valid: [() => 1], invalid: ['fn'] },
  { factory: 'custom', build: (Z) => Z.custom<string>((v) => typeof v === 'string'), valid: ['x'], invalid: [1] },
  { factory: 'instanceof', build: (Z) => Z.instanceof(Widget), valid: [new Widget('w')], invalid: [{ id: 'w' }] },
  {
    factory: 'preprocess',
    build: (Z) => Z.preprocess((v) => (typeof v === 'string' ? Number(v) : v), Z.number()),
    valid: ['2', 3],
    invalid: ['x', null],
  },
  {
    factory: 'clone',
    build: (Z) => Z.clone(Z.object({ tags: Z.array(Z.string().min(1)) })),
    valid: [{ tags: ['a'] }],
    invalid: [{ tags: [''] }, {}],
  },
  {
    factory: 'object',
    build: (Z) => Z.object({ name: Z.string(), age: Z.number().int().optional() }),
    valid: [{ name: 'a' }, { name: 'a', age: 2, extra: true }],
    invalid: [{}, { name: 1 }, { name: 'a', age: 1.5 }, null],
  },
  {
    factory: 'strictObject',
    build: (Z) => Z.strictObject({ name: Z.string() }),
    valid: [{ name: 'a' }],
    invalid: [{ name: 'a', extra: true }],
  },
  {
    factory: 'looseObject',
    build: (Z) => Z.looseObject({ name: Z.string() }),
    valid: [{ name: 'a', extra: true }],
    invalid: [{ extra: true }],
  },
  {
    factory: 'union',
    build: (Z) => Z.union([Z.string(), Z.object({ n: Z.number() })]),
    valid: ['x', { n: 1 }],
    invalid: [{ n: 'x' }, 1],
  },
  {
    factory: 'discriminatedUnion',
    build: (Z) =>
      Z.discriminatedUnion('kind', [
        Z.object({ kind: Z.literal('a'), a: Z.string() }),
        Z.object({ kind: Z.literal('b'), b: Z.number() }),
      ]),
    valid: [
      { kind: 'a', a: 'x' },
      { kind: 'b', b: 1 },
    ],
    invalid: [{ kind: 'c' }, { kind: 'a', a: 1 }, {}],
  },
  {
    factory: 'intersection',
    build: (Z) => Z.intersection(Z.object({ a: Z.string() }), Z.object({ b: Z.number() })),
    valid: [{ a: 'x', b: 1 }],
    invalid: [{ a: 'x' }, { b: 1 }],
  },
  {
    factory: 'record',
    build: (Z) => Z.record(Z.string(), Z.array(Z.number())),
    valid: [{}, { a: [1] }],
    invalid: [{ a: ['x'] }, []],
  },
  {
    factory: 'tuple',
    build: (Z) => Z.tuple([Z.string(), Z.number()], Z.boolean()),
    valid: [
      ['a', 1],
      ['a', 1, true],
    ],
    invalid: [['a'], ['a', 1, 'x']],
  },
];

type ChainCase = { name: string; build: (Z: Namespace) => realZ.ZodType; valid: unknown[]; invalid: unknown[] };

const chainCases: ChainCase[] = [
  {
    name: 'string checks and formats',
    build: (Z) =>
      Z.string()
        .trim()
        .min(1)
        .max(5)
        .regex(/^[a-z]+$/),
    valid: [' abc '],
    invalid: ['', 'abcdef', 'ABC'],
  },
  {
    name: 'number checks',
    build: (Z) => Z.number().int().nonnegative().max(10),
    valid: [0, 10],
    invalid: [-1, 11, 1.2],
  },
  {
    name: 'default and describe',
    build: (Z) => Z.string().default('d').describe('text'),
    valid: [undefined, 'x'],
    invalid: [1],
  },
  { name: 'nullish', build: (Z) => Z.number().nullish(), valid: [null, undefined, 1], invalid: ['1'] },
  { name: 'refine', build: (Z) => Z.number().refine((n) => n % 2 === 0, 'must be even'), valid: [2], invalid: [3] },
  {
    name: 'superRefine',
    build: (Z) =>
      Z.string().superRefine((value, ctx) => {
        if (value === 'bad') ctx.addIssue({ code: 'custom', message: 'no bad' });
      }),
    valid: ['ok'],
    invalid: ['bad'],
  },
  { name: 'transform', build: (Z) => Z.string().transform((s) => s.length), valid: ['abc'], invalid: [1] },
  { name: 'pipe', build: (Z) => Z.string().transform(Number).pipe(Z.number().int()), valid: ['3'], invalid: ['1.5'] },
  { name: 'or / and', build: (Z) => Z.string().or(Z.number()).and(Z.any()), valid: ['x', 1], invalid: [true] },
  { name: 'array() and nonempty', build: (Z) => Z.string().array().nonempty(), valid: [['a']], invalid: [[]] },
  { name: 'catch', build: (Z) => Z.number().catch(0), valid: [1, 'x'], invalid: [] },
  {
    name: 'object helpers',
    build: (Z) =>
      Z.object({ a: Z.string(), b: Z.number(), c: Z.boolean() })
        .extend({ d: Z.string().optional() })
        .pick({ a: true, b: true, d: true })
        .omit({ b: true })
        .partial({ a: true })
        .strict(),
    valid: [{}, { a: 'x', d: 'y' }],
    invalid: [{ a: 1 }, { b: 1 }],
  },
  {
    name: 'merge',
    build: (Z) => Z.object({ a: Z.string() }).merge(Z.object({ b: Z.number().optional() })),
    valid: [{ a: 'x' }, { a: 'x', b: 1 }],
    invalid: [{ b: 1 }, { a: 'x', b: 'y' }],
  },
  {
    name: 'catchall',
    build: (Z) => Z.object({ a: Z.string() }).catchall(Z.number()),
    valid: [{ a: 'x', n: 1 }],
    invalid: [{ a: 'x', n: 'y' }],
  },
  {
    name: 'enum extract / exclude',
    build: (Z) => Z.enum(['a', 'b', 'c']).exclude(['c']),
    valid: ['a'],
    invalid: ['c'],
  },
  {
    name: 'nested optional sections',
    build: (Z) =>
      Z.object({
        info: Z.object({ name: Z.string().min(1), version: Z.string() }),
        auth: Z.object({ mode: Z.enum(['public', 'remote']), issuer: Z.url().optional() }).optional(),
        tags: Z.array(Z.string()).optional().default([]),
      }),
    valid: [{ info: { name: 'a', version: '1' } }, { info: { name: 'a', version: '1' }, auth: { mode: 'public' } }],
    invalid: [{ info: { name: '', version: '1' } }, { info: { name: 'a', version: '1' }, auth: { mode: 'x' } }],
  },
];

function expectSameResult(internal: realZ.ZodType, eager: realZ.ZodType, input: unknown): void {
  const expected = eager.safeParse(input);
  const actual = internal.safeParse(input);
  expect(actual.success).toBe(expected.success);
  if (expected.success && typeof expected.data === 'function') {
    expect(typeof actual.data).toBe('function');
  } else if (expected.success) {
    expect(actual.data).toEqual(expected.data);
  } else {
    expect(actual.error?.issues).toEqual(expected.error.issues);
    expect(actual.error?.message).toBe(expected.error.message);
  }
}

function expectSameJSONSchema(build: (Z: Namespace) => realZ.ZodType): void {
  let expected: unknown;
  try {
    expected = realZ.toJSONSchema(build(realZ));
  } catch (error) {
    expect(() => toJSONSchema(build(internalZ))).toThrow((error as Error).message);
    return;
  }
  expect(toJSONSchema(build(internalZ))).toEqual(expected);
}

describe('public z', () => {
  it('passes every leaf factory through as Zod’s own function', () => {
    for (const name of LEAF_FACTORIES) {
      expect((z as unknown as Record<string, unknown>)[name]).toBe((realZ as unknown as Record<string, unknown>)[name]);
    }
  });

  it('returns Zod’s own schemas from leaf factories', () => {
    const schema = z.string();
    expect(isLazy(schema)).toBe(false);
    expect(schema).toBeInstanceOf(realZ.ZodString);
    expect(isLazy(z.array(z.string()))).toBe(false);
  });

  it('defers only the compound factories', () => {
    for (const name of HEAVY_FACTORIES) {
      expect((z as unknown as Record<string, unknown>)[name]).not.toBe(
        (realZ as unknown as Record<string, unknown>)[name],
      );
    }
  });
});

describe('internalZ', () => {
  it('has a parity case for every factory it defers', () => {
    const covered = new Set(factoryCases.map((c) => c.factory));
    expect([...LEAF_FACTORIES, ...HEAVY_FACTORIES].filter((name) => !covered.has(name))).toEqual([]);
  });

  it('defers only factories Zod has', () => {
    for (const name of [...LEAF_FACTORIES, ...HEAVY_FACTORIES]) {
      expect(typeof (realZ as unknown as Record<string, unknown>)[name]).toBe('function');
    }
  });

  describe.each(factoryCases)('z.$factory()', ({ build, valid, invalid }) => {
    it('returns a stand-in that builds nothing until it is used', () => {
      const schema = build(internalZ);
      expect(isLazy(schema)).toBe(true);
      expect(isBuilt(schema)).toBe(false);
    });

    it('accepts and rejects the same inputs as Zod, with the same issues', () => {
      const internal = build(internalZ);
      const eager = build(realZ);
      for (const input of [...valid, ...invalid]) expectSameResult(internal, eager, input);
    });

    it('converts to the same JSON Schema', () => {
      expectSameJSONSchema(build);
    });
  });

  describe.each(chainCases)('$name', ({ build, valid, invalid }) => {
    it('accepts and rejects the same inputs as Zod, with the same issues', () => {
      const internal = build(internalZ);
      const eager = build(realZ);
      for (const input of [...valid, ...invalid]) expectSameResult(internal, eager, input);
    });

    it('converts to the same JSON Schema', () => {
      expectSameJSONSchema(build);
    });
  });

  it('passes a stand-in to z.instanceof(Object) without building it, and refuses what Zod refuses', () => {
    const plan = internalZ.object({ name: internalZ.string() });
    const metadata = internalZ.object({ plan: internalZ.instanceof(Object) });

    expect(metadata.parse({ plan }).plan).toBe(plan);
    expect(isBuilt(plan)).toBe(false);
    for (const input of [{ plan: 1 }, { plan: 'a' }, { plan: null }, { plan: Object.create(null) }, {}]) {
      expectSameResult(metadata, realZ.object({ plan: realZ.instanceof(Object) }), input);
    }
  });

  it('leaves z.instanceof of any other class as Zod’s own', () => {
    const date = internalZ.instanceof(Date);

    expect(date.safeParse(internalZ.object({})).success).toBe(false);
    expectSameResult(date, realZ.instanceof(Date), new Date(0));
  });

  it('builds leaf children with their parent, so the built schema holds Zod’s own leaves', () => {
    const name = internalZ.string().min(1);
    const tags = internalZ.array(internalZ.string());
    const schema = internalZ.object({ name, tags });

    expect(schema.parse({ name: 'a', tags: [] })).toEqual({ name: 'a', tags: [] });

    expect(schema.shape.name).toBe(targetOf(name).materialize());
    expect(isLazy(schema.shape.name)).toBe(false);
    expect(isLazy(schema.shape.tags)).toBe(false);
    expect(schema.shape.tags.element).toBeInstanceOf(realZ.ZodString);
  });

  it('keeps compound children deferred until they are parsed', () => {
    const deep = internalZ.object({ issuer: internalZ.string() });
    const auth = internalZ.object({ deep });
    const schema = internalZ.object({ name: internalZ.string(), auth: auth.optional() });

    schema.parse({ name: 'a' });

    expect(isBuilt(auth)).toBe(true);
    expect(isBuilt(deep)).toBe(false);

    schema.parse({ name: 'a', auth: { deep: { issuer: 'x' } } });
    expect(isBuilt(deep)).toBe(true);
  });

  it('keeps the compound children of a clone deferred until they are parsed', () => {
    const text = internalZ.object({ type: internalZ.literal('text') });
    const image = internalZ.object({ type: internalZ.literal('image') });
    const list = internalZ.clone(internalZ.array(internalZ.union([text, image])));

    expect(list.parse([{ type: 'text' }])).toEqual([{ type: 'text' }]);

    expect(isBuilt(text)).toBe(true);
    expect(isBuilt(image)).toBe(false);
  });

  it('reuses a compound child that is already built', () => {
    const shared = internalZ.object({ id: internalZ.string() });
    shared.parse({ id: 'x' });
    const schema = internalZ.object({ shared });

    schema.parse({ shared: { id: 'y' } });

    expect(schema.shape.shared).toBe(targetOf(shared).materialize());
  });

  it('leaves Zod’s memoizer in place for every other schema', () => {
    const before = realZ.config().memoizer;
    internalZ.object({ a: internalZ.string() }).parse({ a: 'x' });
    expect(realZ.config().memoizer).toBe(before);

    type Node = { next?: Node };
    const node: realZ.ZodType<Node> = realZ.lazy(() => realZ.object({ next: node.optional() }));
    const cyclic: Node = {};
    cyclic.next = cyclic;
    const parsed = node.parse(cyclic);
    expect(parsed.next).toBe(parsed);
  });

  it('restores Zod’s memoizer when a build throws', () => {
    const before = realZ.config().memoizer;
    const broken = internalZ
      .object({ a: internalZ.string() })
      .refine(() => true)
      .pick({ a: true });
    expect(() => broken.parse({ a: 'x' })).toThrow('.pick() cannot be used on object schemas containing refinements');
    expect(realZ.config().memoizer).toBe(before);
  });

  describe.each([
    [
      '.merge()',
      (node: realZ.ZodType) => internalZ.object({ extra: internalZ.string().optional() }).merge(node as never),
    ],
    ['record()', (node: realZ.ZodType) => internalZ.record(internalZ.string(), node)],
    [
      'discriminatedUnion()',
      (node: realZ.ZodType) =>
        internalZ.discriminatedUnion('kind', [internalZ.object({ kind: internalZ.literal('leaf') }), node as never]),
    ],
  ])('a schema of the caller’s that %s builds along with its own', (_method, embed) => {
    it('keeps Zod’s memoizer, so it still parses a cyclic input', () => {
      type Node = { kind: 'node'; next?: Node };
      const node: realZ.ZodType<Node> = z.object({
        kind: z.literal('node'),
        get next(): realZ.ZodOptional<realZ.ZodType<Node>> {
          return node.optional();
        },
      });
      embed(node).safeParse({ kind: 'node' });

      const cyclic: Node = { kind: 'node' };
      cyclic.next = cyclic;
      const parsed = node.parse(cyclic);
      expect(parsed.next).toBe(parsed);
    });
  });

  it('keeps Zod’s memoizer for a schema from another copy of lazy-zod, built along with its own', () => {
    type Node = { kind: 'node'; next?: Node };
    let otherZ: Namespace = z;
    jest.isolateModules(() => {
      otherZ = jest.requireActual<typeof import('../index')>('../index').z;
    });
    expect(otherZ).not.toBe(z);
    const node: realZ.ZodType<Node> = otherZ.object({
      kind: otherZ.literal('node'),
      get next(): realZ.ZodOptional<realZ.ZodType<Node>> {
        return node.optional();
      },
    });
    internalZ.record(internalZ.string(), node).safeParse({});

    const cyclic: Node = { kind: 'node' };
    cyclic.next = cyclic;
    const parsed = node.parse(cyclic);
    expect(parsed.next).toBe(parsed);
  });

  it('builds around the memoizer Zod attaches to every container', () => {
    realZ.object({});
    const memoizer = realZ.config().memoizer;
    expect(memoizer).toBe(realZ.memoizer());
    expect(typeof memoizer?.attach).toBe('function');
  });

  it('builds with whatever Zod does when Zod has no memoizer to swap', () => {
    jest.isolateModules(() => {
      jest.doMock('zod', () => {
        const actual = jest.requireActual<typeof import('zod')>('zod');
        return { ...actual, z: { ...actual.z, memoizer: undefined, config: () => ({}) } };
      });
      const { internalZ: withoutMemoizer } = jest.requireActual<typeof import('../internal-z')>('../internal-z');
      const schema = withoutMemoizer.object({
        name: withoutMemoizer.string(),
        auth: withoutMemoizer.object({ issuer: withoutMemoizer.url() }).optional(),
      });
      expect(schema.parse({ name: 'a' })).toEqual({ name: 'a' });
      expect(schema.safeParse({ name: 'a', auth: { issuer: 'x' } }).success).toBe(false);
    });
  });

  it('answers introspection like the schema it stands for', () => {
    const base = internalZ.object({ kind: internalZ.literal('a'), size: internalZ.number().optional() });
    const union = internalZ.discriminatedUnion('kind', [base, internalZ.object({ kind: internalZ.literal('b') })]);
    const extended = base.extend({ label: internalZ.string().describe('Label') });

    expect(base).toBeInstanceOf(realZ.ZodObject);
    expect(internalZ.string()).toBeInstanceOf(realZ.ZodString);
    expect(internalZ.enum(['x', 'y']).options).toEqual(['x', 'y']);
    expect(Object.keys(base.shape)).toEqual(['kind', 'size']);
    expect(base._def.type).toBe('object');
    expect(base.shape.size.isOptional()).toBe(true);
    expect(extended.shape.label.description).toBe('Label');
    expect(union.parse({ kind: 'b' })).toEqual({ kind: 'b' });
    expect(realZ.fromJSONSchema(toJSONSchema(extended) as never).parse({ kind: 'a', label: 'l' })).toEqual({
      kind: 'a',
      label: 'l',
    });
  });

  it('carries the same types as z', () => {
    const schema = internalZ.object({ a: internalZ.string(), b: internalZ.number().optional() });
    type Parsed = internalZ.infer<typeof schema>;
    const value: Parsed = { a: 'x' };
    const typed: internalZ.ZodType<Parsed> = schema;
    expect(typed.parse(value)).toEqual({ a: 'x' });
  });

  it('makes no function per stand-in: two alike stand-ins hold the same functions', () => {
    const functionsOf = (schema: unknown) =>
      Object.values(targetOf(schema)).filter((value) => typeof value === 'function');
    const builds: Array<() => unknown> = [
      () => internalZ.string(),
      () => internalZ.object({ a: internalZ.number() }),
      () => internalZ.string().min(1).optional(),
      () => internalZ.union([internalZ.string(), internalZ.number()]).optional(),
    ];

    for (const build of builds) {
      const first = functionsOf(build());
      // At most its factory, zod's own: a chained stand-in holds its parent and method name alone
      expect(first.length).toBeLessThanOrEqual(1);
      expect(functionsOf(build())).toEqual(first);
    }
  });

  it('parses without zod’s JIT unless the caller asks for it, and gives zod’s result', () => {
    const schema = internalZ.object({ name: internalZ.string() });
    const real = targetOf(schema).materialize() as unknown as { safeParse: (...args: unknown[]) => unknown };
    const safeParse = jest.spyOn(real, 'safeParse');

    expect(schema.safeParse({ name: 'a' })).toEqual(realZ.object({ name: realZ.string() }).safeParse({ name: 'a' }));
    schema.safeParse({ name: 'b' }, { jitless: false, reportInput: true });

    expect(safeParse.mock.calls).toEqual([
      [{ name: 'a' }, { jitless: true }],
      [{ name: 'b' }, { jitless: false, reportInput: true }],
    ]);
  });

  it('gives zod a context of its own on every parse, which an older zod may write to', () => {
    const schema = internalZ.string();
    const real = targetOf(schema).materialize() as unknown as { parse: (...args: unknown[]) => unknown };
    const contexts: object[] = [];
    jest.spyOn(real, 'parse').mockImplementation((data: unknown, context?: unknown) => {
      contexts.push(Object.assign(context as object, { async: false }));
      return data;
    });

    expect(schema.parse('a')).toBe('a');
    expect(schema.parse('b')).toBe('b');
    expect(contexts[0]).not.toBe(contexts[1]);
    expect(contexts[1]).toEqual({ jitless: true, async: false });
  });

  it('keeps no field it does not need: its arguments, and the factory or parent and method it builds from', () => {
    const fields = (schema: unknown) => Reflect.ownKeys(targetOf(schema) as object).length;

    expect(fields(internalZ.string())).toBe(2);
    expect(fields(internalZ.string().optional())).toBe(3);
    expect(fields(internalZ.object({ a: internalZ.string() }))).toBe(2);
  });

  it('lets a built stand-in go of the arguments it was made with', () => {
    const shape = { name: internalZ.string() };
    const options = [internalZ.literal('a'), internalZ.literal('b')];
    const object = internalZ.object(shape);
    const union = internalZ.union(options).optional();

    object.parse({ name: 'x' });
    union.parse('a');

    for (const target of [object, union].map(targetOf)) {
      const held = Object.values(target).flatMap((value) => (Array.isArray(value) ? value : [value]));
      expect(held).not.toContain(shape);
      expect(held).not.toContain(options);
    }
  });

  it('lets a built chained stand-in go of the stand-in it was chained on', () => {
    const parent = internalZ.object({ a: internalZ.string() });
    const extended = parent.extend({ b: internalZ.number() });

    extended.parse({ a: 'x', b: 1 });

    expect(Object.values(targetOf(extended))).not.toContain(targetOf(parent));
  });

  it('builds from the same arguments when a build that threw is tried again', () => {
    const shape = { a: internalZ.string() };
    const conflicting = { message: 'm', error: 'e' };
    const object = internalZ.object(shape, conflicting);
    const optional = internalZ.object(shape, conflicting).optional();

    for (const schema of [object, optional, object, optional]) {
      expect(() => schema.parse({ a: 1 })).toThrow('Cannot specify both `message` and `error` params');
    }
  });
});
