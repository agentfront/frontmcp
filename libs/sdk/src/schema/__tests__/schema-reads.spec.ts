import type { JsonSchemaObject } from '../entry-schema.types';
import { compileJsonSchemaCheck } from '../json-schema-check';
import {
  AJV_READ_KEYWORDS,
  countedForAjv,
  countingItself,
  mapSchemas,
  plainPartsFirst,
  plainPropertiesFirst,
  Unchecked,
  withoutProblems,
  withReadLimit,
} from '../schema-reads';

const COMMENT = {
  type: 'object',
  properties: { replies: { type: 'array', items: { $ref: '#/$defs/comment' } }, text: { type: 'string' } },
  required: ['text'],
};
const THREAD: JsonSchemaObject = {
  type: 'object',
  properties: { title: { type: 'string' }, thread: { $ref: '#/$defs/comment' } },
  $defs: { comment: COMMENT },
};

/** A comment with `levels` of replies below it, the last of which says `text`. */
function commentWith(levels: number, text: unknown): object {
  let comment: object = { text };
  for (let level = 0; level < levels; level++) comment = { text: 'more', replies: [comment] };
  return comment;
}

describe('a check with a schema that has references', () => {
  it('takes a comment with replies, and names what is wrong in the last one', () => {
    const check = compileJsonSchemaCheck(THREAD);

    expect(check({ title: 'Plans', thread: commentWith(500, 'done') })).toBeUndefined();
    expect(check({ thread: commentWith(3, 5) })).toEqual([
      { path: ['thread', 'replies', 0, 'replies', 0, 'replies', 0, 'text'], message: 'must be string' },
    ]);
  });

  it('takes a list, and names the item that is wrong', () => {
    const check = compileJsonSchemaCheck(THREAD);
    const replies: object[] = Array.from({ length: 30_000 }, (_, index) => ({ text: `${index}` }));

    expect(check({ thread: { text: 'all', replies } })).toBeUndefined();
    replies[20_000] = { text: 5 };
    expect(check({ thread: { text: 'all', replies } })).toEqual([
      { path: ['thread', 'replies', 20_000, 'text'], message: 'must be string' },
    ]);
  });

  it.each<[string, string, JsonSchemaObject]>([
    ['a definition with the name of a keyword', '#/$defs/enum', { $defs: { enum: { type: 'string' } } }],
    ['a property with the name of a keyword', '#/properties/const', { properties: { const: { type: 'string' } } }],
    ['a default', '#/default', { default: { type: 'string' } }],
    ['an example', '#/examples/0', { examples: [{ type: 'string' }] }],
    ['a part of a keyword of its own', '#/x-types/default', { 'x-types': { default: { type: 'string' } } }],
  ])('takes a reference to %s', (_name, $ref, schema) => {
    const check = compileJsonSchemaCheck({ ...schema, additionalProperties: { $ref } });

    expect(check({ a: 'x' })).toBeUndefined();
    expect(check({ a: 1 })).toEqual([{ path: ['a'], message: 'must be string' }]);
  });

  it.each<[string, string, JsonSchemaObject]>([
    ['the value of a const', '#/properties/b/const', { properties: { b: { const: { type: 'string' } } } }],
    [
      'a part of the value of a const',
      '#/properties/b/const/a',
      { properties: { b: { const: { a: { type: 'string' } } } } },
    ],
    ['a value of an enum', '#/properties/b/enum/0', { properties: { b: { enum: [{ type: 'string' }] } } }],
    ['all definitions', '#/$defs', { $defs: { a: { type: 'string' } } }],
    ['all schemas of a keyword, by its $id', 'all', { dependentSchemas: { $id: 'all', type: 'string' } as never }],
  ])('takes no reference to %s', (_name, $ref, schema) => {
    const error = 'A JSON Schema cannot be checked with a $ref to the value of a const or an enum';

    expect(() => compileJsonSchemaCheck({ ...schema, additionalProperties: { $ref } })).toThrow(error);
  });

  it('takes a const that looks like a reference', () => {
    const $defs = { text: { type: 'string' } };
    const properties = { a: { const: { $ref: '#/$defs/text' } }, b: { $ref: '#/$defs/text' } };

    expect(compileJsonSchemaCheck({ $defs, properties })({ a: { $ref: '#/$defs/text' }, b: 'x' })).toBeUndefined();
  });

  it('names a required property that a kind asks for', () => {
    const shape = { anyOf: [{ $ref: '#/$defs/group' }, { type: 'object', properties: { size: { type: 'number' } } }] };
    const group = {
      type: 'object',
      properties: { shapes: { type: 'array', items: { $ref: '#/$defs/shape' } }, name: { type: 'string' } },
      required: ['name'],
    };
    const check = compileJsonSchemaCheck({
      type: 'object',
      properties: { shape: { $ref: '#/$defs/group' } },
      $defs: { group, shape },
    });
    const shapes = Array.from({ length: 20_000 }, () => ({ size: 1 }));

    expect(check({ shape: { name: 'all', shapes } })).toBeUndefined();
    expect(check({ shape: { shapes } })).toEqual([
      { path: ['shape', 'name'], message: "must have required property 'name'" },
    ]);
  });

  it('counts the path of a repeated problem once', () => {
    const name = 'k'.repeat(30_000);
    const branchOf = (type: string) => ({ properties: { [name]: { type } } });
    const messagesOf = (repeated: number) => {
      const anyOf = [...Array<object>(repeated).fill(branchOf('number')), branchOf('boolean')];
      const rows = { type: 'array', items: { $ref: '#/$defs/row' } };
      const check = compileJsonSchemaCheck({
        properties: { rows, one: { anyOf } },
        $defs: { row: { type: 'number' } },
      });
      return check({ rows: Array(20_000).fill(1), one: { [name]: 'a' } })?.map(({ message }) => message);
    };

    expect(messagesOf(5)).toEqual(['must be number', 'must be boolean']);
    expect(messagesOf(50)).toEqual(['must be number']);
  });
});

describe('a check with a schema that refers to a meta-schema', () => {
  const DRAFTS = [
    ['2020-12', 'https://json-schema.org/draft/2020-12/schema'],
    ['2019-09', 'https://json-schema.org/draft/2019-09/schema'],
    ['draft-07', 'http://json-schema.org/draft-07/schema#'],
  ];

  it.each(DRAFTS)('takes a schema of %s, and names what is wrong in another one', (_name, $schema) => {
    const check = compileJsonSchemaCheck({ $schema, type: 'object', properties: { rows: { $ref: $schema } } });
    const names = Array.from({ length: 2_000 }, (_, index) => `field${index}`);
    const fields = Object.fromEntries(names.map((name) => [name, { type: ['string', 'null'], maxLength: 40 }]));

    expect(
      check({ rows: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }),
    ).toBeUndefined();
    expect(check({ rows: { properties: fields, required: names } })).toBeUndefined();
    expect(check({ rows: { items: { maxLength: -1 } } })).toHaveLength(1);
    expect(check({ rows: { properties: { ...fields, last: { maxLength: -1 } } } })).toHaveLength(1);
    expect(check({ rows: { type: names } })).not.toBeUndefined();
  });

  it('takes one part of it, and the parts that this refers to', () => {
    const $id = 'https://json-schema.org/draft/2020-12/rows';
    const check = compileJsonSchemaCheck({ $id, properties: { rows: { $ref: 'meta/applicator' } } });

    expect(check({ rows: { items: { type: 'string' }, anyOf: [true] } })).toBeUndefined();
    expect(check({ rows: { anyOf: [] } })).toEqual([
      { path: ['rows', 'anyOf'], message: 'must NOT have fewer than 1 items' },
    ]);
  });
});

describe('a check with a schema that has many parts', () => {
  const list = Array.from({ length: 80 }, (_, index) => `p${index}`);
  const each = (part: unknown) => Object.fromEntries(list.map((name) => [name, part]));
  const NUMBER = { type: 'number' };

  it.each<[string, JsonSchemaObject, object, object]>([
    ['allOf', { allOf: list.map((name) => ({ properties: { [name]: NUMBER } })) }, { p79: 1 }, { p79: 'a' }],
    ['anyOf', { anyOf: list.map((name) => ({ required: [name] })) }, { p79: 1 }, { p80: 1 }],
    ['oneOf', { oneOf: list.map((name) => ({ required: [name] })) }, { p79: 1 }, { p78: 1, p79: 1 }],
    ['properties', { properties: each(NUMBER) }, each(1), { ...each(1), p79: 'a' }],
    ['patternProperties', { patternProperties: each(NUMBER) }, { p79: 1 }, { p79: 'a' }],
    ['dependentSchemas', { dependentSchemas: each({ required: ['a'] }) }, { p79: 1, a: 1 }, { p79: 1 }],
    ['dependentRequired', { dependentRequired: each(['a']) }, { p79: 1, a: 1 }, { p79: 1 }],
    ['dependencies', { dependencies: { ...each(['a']), p79: { required: ['b'] } } }, { p79: 1, b: 1 }, { p79: 1 }],
  ])('checks the last one of %s, also below not and beside a long list', (_name, schema, right, wrong) => {
    const properties = { list: { type: 'array', items: NUMBER }, is: schema, isNot: { not: schema } };
    const check = compileJsonSchemaCheck({ type: 'object', properties });

    for (const numbers of [[1], Array(16_000).fill(1)]) {
      expect(check({ list: numbers, is: right, isNot: wrong })).toBeUndefined();
      expect(check({ list: numbers, is: wrong })?.[0].path[0]).toBe('is');
      expect(check({ list: numbers, isNot: right })).toEqual([{ path: ['isNot'], message: 'must NOT be valid' }]);
    }
  });

  it('knows which properties one of many branches has read', () => {
    const oneOf = list.map((name) => ({ properties: { [name]: NUMBER }, required: [name] }));
    const check = compileJsonSchemaCheck({ oneOf, unevaluatedProperties: false });

    expect(check({ p79: 1 })).toBeUndefined();
    expect(check({ p79: 1, more: 1 })).toEqual([{ path: [], message: 'must NOT have unevaluated properties' }]);
  });
});

describe('a check with a schema that has no references', () => {
  it('names the first problems, and how many more there are', () => {
    const check = compileJsonSchemaCheck({ type: 'array', items: { type: 'string' } });
    const problemsOf = (count: number) => check(Array.from({ length: count }, (_, index) => index)) ?? [];

    expect(problemsOf(20)).toHaveLength(20);
    expect(problemsOf(20)[19]).toEqual({ path: [19], message: 'must be string' });
    expect(problemsOf(30)).toHaveLength(20);
    expect(problemsOf(30)[19]).toEqual({ path: [], message: '11 more problems are not named' });
  });

  it('names fewer problems where their paths are long, with the property in them', () => {
    const check = compileJsonSchemaCheck({ type: 'object', additionalProperties: false });
    const issuesOf = (length: number) =>
      check(Object.fromEntries(Array.from({ length: 10 }, (_, index) => [index + 'k'.repeat(length - 1), 1]))) ?? [];

    expect(issuesOf(10_000)).toHaveLength(10);
    expect(issuesOf(30_000).map(({ path }) => path.join('.').length)).toEqual([30_000, 30_000, 30_000, 0]);
    expect(issuesOf(30_000)[3].message).toBe('7 more problems are not named');
    expect(issuesOf(200_000).map(({ path }) => path.join('.').length)).toEqual([200_000, 0]);
  });

  it.each([
    ['2020-12', { prefixItems: [{ type: 'string' }] }],
    ['draft-07', { $schema: 'http://json-schema.org/draft-07/schema#', items: [{ type: 'string' }] }],
  ])(
    'asks for what stands beside a tuple that a list has no items for, %s',
    (_name, { $schema, ...tuple }: JsonSchemaObject) => {
      const withNumber = { ...tuple, contains: { type: 'number' } };
      const check = compileJsonSchemaCheck({ $schema, properties: { is: withNumber, isNot: { not: withNumber } } });

      expect(check({ is: ['a', 1], isNot: [] })).toBeUndefined();
      expect(check({ is: [] })).toHaveLength(1);
      expect(check({ isNot: ['a', 1] })).toHaveLength(1);
    },
  );
});

describe('withReadLimit', () => {
  const { schema, counting } = countingItself(THREAD);
  const read = (times: number) => () => {
    const { properties } = schema as { properties: { thread: { type?: string } } };
    for (let time = 0; time < times; time++) void properties.thread.type;
    return 'read';
  };

  it('gives what the validator gave, and the failures it counted', () => {
    expect(withReadLimit({}, { limit: 10 }, read(10))).toEqual({ result: 'read', failures: 0 });
  });

  it('ends a check with more reads, and names the property it was in', () => {
    expect(withReadLimit({}, { limit: 10 }, read(11))).toEqual(
      new Unchecked('it takes more reads than the limit of a check', 'thread'),
    );
  });

  it('allows one read of each part with each schema', () => {
    const value = { thread: commentWith(10, 'done') };

    expect(withReadLimit(value, { limit: 10, counting }, read(100))).toMatchObject({ result: 'read' });
    expect(withReadLimit({}, { limit: 10, counting }, read(100))).toBeInstanceOf(Unchecked);
  });

  it('counts an item of a list for each schema that it is checked with', () => {
    const read = AJV_READ_KEYWORDS[0].compile?.(true, { items: { anyOf: [{ const: 1 }, { const: 2 }, { const: 3 }] } });
    const list = Array(160).fill(1);

    expect(withReadLimit(list, { limit: 52 }, () => read?.(list))).toMatchObject({ result: true });
    expect(withReadLimit(list, { limit: 50 }, () => read?.(list))).toBeInstanceOf(Unchecked);
  });

  it('gives on any other error, and counts nothing after it', () => {
    const failing = () => {
      throw new TypeError('not a schema');
    };

    expect(() => withReadLimit({}, { limit: 1 }, failing)).toThrow('not a schema');
    expect(read(100)()).toBe('read');
  });
});

describe('the copies of a schema', () => {
  const named = { kind: { const: 'a' }, next: { $ref: '#/$defs/node' } };
  const node = { type: 'object', properties: { next: named.next, kind: named.kind }, required: ['kind'] };

  it('have the properties without a reference first', () => {
    expect(Object.keys((plainPropertiesFirst(node) as typeof node).properties)).toEqual(['kind', 'next']);
    expect(plainPartsFirst(node)).toEqual({
      'frontmcp:first': { properties: { kind: { const: 'a' } }, required: ['kind'] },
      ...node,
    });
    expect(plainPartsFirst({ properties: { kind: named.kind } })).toEqual({ properties: { kind: named.kind } });
  });

  it('count the reads of what refers to a schema or goes through a whole list, object or text', () => {
    expect(
      countedForAjv({ ...node, properties: { ...node.properties, tags: { items: {} }, id: { maxLength: 5 } } }),
    ).toEqual({
      counting: 3,
      schema: {
        ...node,
        properties: {
          next: { 'frontmcp:reads': 'next', $ref: '#/$defs/node' },
          kind: { 'frontmcp:reads': 'kind', const: 'a' },
          tags: { 'frontmcp:reads': 'tags', items: {} },
          id: { 'frontmcp:reads': 'id', maxLength: 5 },
        },
      },
    });
  });

  it.each<[string, JsonSchemaObject]>([
    ['all other names', { additionalProperties: { $ref: '#/$defs/node' } }],
    ['the branches of an anyOf', { anyOf: [{ $ref: '#/$defs/node' }] }],
    ['a reference beside them', { $ref: '#/$defs/node' }],
    ['a reference to the schema by its $id', { $id: 'tree', $defs: { node: { items: { $ref: 'tree' } } } }],
  ])('name no property where a schema has %s', (_name, keywords) => {
    const properties = { kind: { type: 'string' }, next: { $ref: '#/$defs/node' } };

    expect(JSON.stringify(countedForAjv({ properties, $defs: { node } }).schema)).toContain('"frontmcp:reads":"next"');
    const { schema } = countedForAjv({ properties, $defs: { node }, ...keywords });
    expect(JSON.stringify(schema)).not.toMatch(/"frontmcp:reads":"/);
  });

  it('count a schema that holds many others, names or values where it stands', () => {
    const codes = Array.from({ length: 80 }, (_, index) => `c${index}`);
    const parts = {
      code: { enum: codes },
      all: { required: codes },
      few: { enum: ['a', 'b'], required: ['a'] },
      any: { properties: Object.fromEntries(codes.slice(0, 12).map((code) => [code, {}])) },
      own: { $defs: Object.fromEntries(codes.map((code) => [code, {}])) },
    };
    const { schema } = countedForAjv({ items: { properties: parts } });

    expect(schema).toMatchObject({
      items: {
        properties: {
          code: { 'frontmcp:reads': 0, ...parts.code },
          all: { 'frontmcp:reads': 0, ...parts.all },
          few: parts.few,
          any: { 'frontmcp:reads': 0, ...parts.any },
        },
      },
    });
    for (const small of ['few', 'own']) {
      expect(schema).not.toHaveProperty(['items', 'properties', small, 'frontmcp:reads']);
    }
  });

  it('say only that a schema that is referred to is broken, beside what else is asked', () => {
    expect(withoutProblems({ $ref: '#/$defs/node', allOf: [{ minProperties: 1 }], type: 'object' })).toEqual({
      type: 'object',
      allOf: [{ minProperties: 1 }, { if: { $ref: '#/$defs/node' }, else: { 'frontmcp:reads': false } }],
    });
  });

  it.each(['frontmcp:reads', 'frontmcp:first', 'frontmcp:uniqueItems'])(
    'take no schema that has %s itself',
    (keyword) => {
      const error = `A JSON Schema with the keyword ${keyword} cannot be checked`;

      expect(() => compileJsonSchemaCheck({ properties: { a: { [keyword]: true } } })).toThrow(error);
      expect(() => compileJsonSchemaCheck({ default: { [keyword]: {} }, $ref: '#/default' })).toThrow(error);
    },
  );

  it.each(['frontmcp:reads', 'frontmcp:first', 'frontmcp:uniqueItems'])(
    'take a schema that has %s as a name or in a value',
    (name) => {
      const check = compileJsonSchemaCheck({
        type: 'object',
        properties: { [name]: { type: 'number' }, tag: { const: { [name]: 1 } }, next: { $ref: '#/$defs/node' } },
        dependentRequired: { [name]: ['tag'] },
        $defs: { node: { properties: { [name]: { enum: [{ [name]: true }] } } } },
      });

      expect(check({ [name]: 1, tag: { [name]: 1 }, next: { [name]: { [name]: true } } })).toBeUndefined();
      expect(check({ [name]: 'a', tag: { [name]: 1 } })).toEqual([{ path: [name], message: 'must be number' }]);
      expect(check({ tag: { [name]: 2 } })).toEqual([{ path: ['tag'], message: 'must be equal to constant' }]);
      expect(compileJsonSchemaCheck({ type: 'string', default: { [name]: 1 } })('a')).toBeUndefined();
    },
  );

  it('leave values and the names of schemas as they are', () => {
    const change = (schema: Record<string, unknown>) => ({ ...schema, seen: true });

    expect(mapSchemas({ properties: { $ref: { const: { $ref: 1 } }, on: true }, enum: [{ a: 1 }] }, change)).toEqual({
      properties: { $ref: { const: { $ref: 1 }, seen: true }, on: true },
      enum: [{ a: 1 }],
      seen: true,
    });
    const names = {
      dependentRequired: { items: ['a'] },
      default: { items: {} },
      dependencies: { items: ['a'], b: {} },
    };
    expect(mapSchemas(names, change)).toEqual({
      ...names,
      dependencies: { items: ['a'], b: { seen: true } },
      seen: true,
    });
  });
});
