/** The checks of all input schemas of a document: they share their parts, and say the same as checks made one by one. */
import { checkValue, compileSchemaCheck, MAX_SCHEMA_PARTS, SchemaPartsError } from '../openapi.schema-check';
import { withPrefixedDefinitions } from '../openapi.schema-definitions';
import { InputSchemaChecks } from '../openapi.schema-parts';

type Json = Record<string, unknown>;

const text = { type: 'string' };
const address = {
  type: 'object',
  properties: { city: text, zip: { type: 'string', pattern: '^\\d{5}$' } },
  required: ['city'],
  additionalProperties: false,
};
const inputs = (properties: Json, more: Json = {}): Json => ({ type: 'object', properties, ...more });

/** Schemas, each with values that it takes and values that it refuses. */
const CASES: Record<string, { schema: unknown; values: unknown[] }> = {
  'required and optional inputs': {
    schema: inputs({ id: { type: 'integer' }, note: text }, { required: ['id'] }),
    values: [{ id: 1 }, { id: 1, note: 'a' }, { note: 'a' }, { id: '1' }, { id: 1, other: true }, [], null, 'a'],
  },
  'a closed object': {
    schema: inputs({ id: text }, { additionalProperties: false }),
    values: [{}, { id: 'a' }, { id: 'a', other: 1 }],
  },
  'a schema for other inputs': {
    schema: inputs({ id: text }, { additionalProperties: { type: 'number', maximum: 5 }, required: ['total'] }),
    values: [{ total: 1 }, { total: 9 }, { id: 'a' }, { id: 1, total: 1 }, { total: 1, more: 'a' }],
  },
  'two inputs that are closed objects together, with patterns whose texts are counted': {
    schema: inputs(
      Object.fromEntries(
        ['x+$', 'y+$'].map((pattern, index) => [
          `body${index}`,
          {
            allOf: ['a', 'b'].map((name) =>
              inputs({ [name]: { type: 'string', pattern } }, { additionalProperties: false }),
            ),
          },
        ]),
      ),
    ),
    values: [
      { body0: { a: 'ax', b: 'xx' }, body1: { a: 'ay' } },
      { body0: { a: 'ay' } },
      { body1: { a: 'ax' } },
      { body0: { c: 'x' } },
      { body0: { a: 'x'.repeat(30_000) + 'a' } },
    ],
  },
  'required names that are not declared': {
    schema: inputs({}, { required: ['id'] }),
    values: [{}, { id: 1 }],
  },
  'a required name that a closed object does not declare': {
    schema: inputs({}, { required: ['id'], additionalProperties: false }),
    values: [{}, { id: 1 }],
  },
  defaults: {
    schema: inputs({ size: { type: 'integer', default: 10 }, sort: { enum: ['a', 'b'], default: 'a' } }),
    values: [{}, { size: 1 }, { sort: 'c' }],
  },
  'objects in objects and lists': {
    schema: inputs({ home: address, others: { type: 'array', items: address, maxItems: 2 } }),
    values: [
      { home: { city: 'Haifa' } },
      { home: { city: 'Haifa', zip: 'x' } },
      { home: {}, others: [{ city: 'Haifa', street: 'a' }] },
      { others: [{ city: 'a' }, { city: 'b' }, { city: 'c' }] },
    ],
  },
  'combined schemas': {
    schema: inputs({
      all: { allOf: [address, { type: 'object', properties: { country: text }, required: ['country'] }] },
      any: { anyOf: [address, text] },
      one: { oneOf: [{ type: 'integer' }, { type: 'number', minimum: 3 }] },
      none: { not: {} },
    }),
    values: [
      { all: { city: 'a', country: 'b' } },
      { all: { city: 'a' } },
      { any: 'a' },
      { any: { zip: '12345' } },
      { one: 5 },
      { one: 2 },
      { none: 1 },
    ],
  },
  'names with a pattern, and limits of names and items': {
    schema: inputs({
      labels: { type: 'object', patternProperties: { '^x-': { type: 'number' } }, additionalProperties: false },
      names: { type: 'object', propertyNames: { maxLength: 2 }, minProperties: 1 },
      tags: { type: 'array', contains: { const: 'a' }, uniqueItems: true },
      pair: { type: 'array', prefixItems: [text, { type: 'number' }], items: false, minItems: 1 },
    }),
    values: [
      { labels: { 'x-a': 1 } },
      { labels: { 'x-a': 'b' } },
      { labels: { b: 1 } },
      { names: { ab: 1 } },
      { names: {} },
      { names: { abc: 1 } },
      { tags: ['a', 'b'] },
      { tags: ['b'] },
      { tags: ['a', 'a'] },
      { pair: ['a', 1] },
      { pair: ['a', 'b'] },
      { pair: ['a', 1, 2] },
    ],
  },
  'dependencies between properties': {
    schema: inputs({ card: { type: 'object', dependentRequired: { number: ['expires'] } } }),
    values: [{ card: {} }, { card: { number: 1 } }, { card: { number: 1, expires: 2 } }],
  },
  'keywords that are left out': {
    schema: inputs({ 'a/b': { type: 'string', pattern: '[' }, c: { not: text }, d: 5, e: true, f: false }),
    values: [{ 'a/b': 'x' }, { c: 'x' }, { d: 1 }, { e: 1 }, { f: 1 }],
  },
  'a pattern whose texts are counted': {
    schema: inputs({ list: { type: 'string', pattern: '^(a+)+$' }, name: text }, { required: ['name'] }),
    values: [
      { name: 'a', list: 'aaa' },
      { name: 'a', list: 'b' },
      { name: 'a', list: `${'a'.repeat(40)}!` },
      { name: 1 },
    ],
  },
  'a pattern whose texts are counted, in other inputs': {
    schema: inputs({ name: text }, { additionalProperties: { type: 'string', pattern: '^(a+)+$' } }),
    values: [{ name: `${'a'.repeat(40)}!` }, { other: 'aa' }, { other: `${'a'.repeat(40)}!` }],
  },
  'a schema that contains itself': {
    schema: inputs(
      { tree: { $ref: '#/$defs/Node' } },
      { $defs: { Node: inputs({ value: text, next: { $ref: '#/$defs/Node' } }) } },
    ),
    values: [{ tree: { value: 'a', next: { value: 'b' } } }, { tree: { next: { value: 1 } } }],
  },
  'a limit of the whole object': {
    schema: inputs({ a: text, b: text }, { minProperties: 1, anyOf: [{ required: ['a'] }, { required: ['b'] }] }),
    values: [{}, { a: 'a' }, { c: 'c' }],
  },
  'no type': { schema: { properties: { a: text } }, values: [{ a: 1 }, { a: 'a' }, 'text'] },
};

/** What a check says of a value, without the objects of Zod in it. */
const said = (schema: Parameters<typeof checkValue>[0], value: unknown): unknown =>
  JSON.parse(JSON.stringify(checkValue(schema, value)));

describe('InputSchemaChecks', () => {
  it.each(Object.keys(CASES))('says the same as a check of the schema by itself: %s', (name) => {
    const { schema, values } = CASES[name];
    // The schemas of all cases are one document
    const checks = new InputSchemaChecks();
    const taken = Object.fromEntries(Object.entries(CASES).map(([key, one]) => [key, checks.read(one.schema)]));

    const shared = taken[name]();
    const alone = compileSchemaCheck(schema);

    expect(shared.unchecked).toEqual(alone.unchecked);
    expect(values.map((value) => said(shared.schema, value))).toEqual(values.map((value) => said(alone.schema, value)));
  });

  it('compiles an input once that several schemas have, whatever else they have', () => {
    const checks = new InputSchemaChecks();
    const [one, other] = [inputs({ home: address, a: text }), inputs({ b: text, home: { ...address } })].map((schema) =>
      checks.read(schema),
    );

    const [first, second] = [one, other].map((take) => (take().schema as unknown as { shape: Json }).shape);

    expect(second['home']).toBe(first['home']);
  });

  it('names a slow pattern with its place in the schema', () => {
    const schema = inputs({ 'a/b': { type: 'array', items: { type: 'string', pattern: '^(a+)+$' } } });

    const { slowPatterns } = new InputSchemaChecks().read(schema)();

    expect(slowPatterns()).toEqual([{ pattern: '^(a+)+$', path: '/properties/a~1b/items' }]);
  });

  it('gives the error of a schema that is no JSON when its check is taken, and the other checks stay', () => {
    const loop: Json = {};
    loop['self'] = loop;
    const checks = new InputSchemaChecks();
    const [broken, whole] = [inputs({ loop }), inputs({ a: text })].map((schema) => checks.read(schema));

    expect(() => broken()).toThrow(/circular/i);
    expect(checkValue(whole().schema, { a: 1 }).ok).toBe(false);
  });

  describe('with a limit', () => {
    const values = Array.from({ length: 100_000 }, (_, index) => index);
    /** An input of 100,000 values that differs from the one of every other number. */
    const large = (number: number) => inputs({ q: { type: 'integer', enum: values, title: `Input ${number}` } });

    it('counts an input of several schemas once', () => {
      const checks = new InputSchemaChecks();

      expect(() => Array.from({ length: 10 }, () => checks.read(large(1)))).not.toThrow();
    });

    it('counts an input once that is read as it is and changed', () => {
      const checks = new InputSchemaChecks();
      const withoutTitle = (schema: unknown) => JSON.parse(JSON.stringify(schema).replace(/,"title":"[^"]*"/, ''));

      for (const number of [1, 2]) {
        checks.read(large(number));
        expect(() => checks.read(large(number), { change: withoutTitle })).not.toThrow();
      }
    });

    it('refuses schemas with more parts, and names the options for them', () => {
      const checks = new InputSchemaChecks();
      const readAll = () => Array.from({ length: 5 }, (_, index) => checks.read(large(index)));

      expect(readAll).toThrow(SchemaPartsError);
      expect(readAll).toThrow(
        `more than ${MAX_SCHEMA_PARTS} parts, where an input that several tools have counts once. Leave operations out ` +
          '(generateOptions.includeTags, includePaths or includeOperations), or allow more with ' +
          'generateOptions.maxTotalSchemaNodes',
      );
    });

    it('counts a closed object again for each reference to it beside other properties', () => {
      const properties = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`p${index}`, text]));
      const beside = (index: number) => ({ $ref: '#/$defs/shared', properties: { [`own${index}`]: text } });
      const schema = inputs(
        { list: { anyOf: Array.from({ length: 500 }, (_, index) => beside(index)) } },
        { $defs: { shared: inputs(properties, { additionalProperties: false }) } },
      );

      expect(() => new InputSchemaChecks().read(schema)).toThrow(SchemaPartsError);
      expect(() => new InputSchemaChecks().read(schema)).toThrow('generateOptions.maxTotalSchemaNodes');
    });

    it('takes the limit of the host, lower or higher', () => {
      expect(() => new InputSchemaChecks(50_000).read(large(1))).toThrow('more than 50000 parts');
      expect(() => new InputSchemaChecks(150_000).read(large(1))).not.toThrow();
      const checks = new InputSchemaChecks(2 * MAX_SCHEMA_PARTS);

      expect(() => Array.from({ length: 4 }, (_, index) => checks.read(large(index)))).not.toThrow();
    });
  });
});

describe('withPrefixedDefinitions', () => {
  it('prefixes each $ref once, below any number of items', () => {
    const inLists = (name: string): Json =>
      Array.from({ length: 12 }).reduce<Json>((items) => ({ type: 'array', items }), { $ref: `#/$defs/${name}` });
    const places = (name: string): Json => ({
      ...inLists(name),
      prefixItems: [inLists(name)],
      additionalProperties: inLists(name),
      anyOf: [inLists(name)],
      properties: { a: inLists(name) },
    });

    expect(withPrefixedDefinitions({ ...places('a'), $defs: { a: places('a') } }, 'input1-')).toEqual({
      ...places('input1-a'),
      $defs: { 'input1-a': places('input1-a') },
    });
  });
});
