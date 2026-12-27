import { answerValidatorOf } from '../answer-validator';
import { compileJsonSchemaCheck } from '../json-schema-check';

// What @frontmcp/protocol serves under this name in a browser or a Worker build
jest.mock('@frontmcp/protocol', () => {
  const { CfWorkerJsonSchemaValidator: AjvJsonSchemaValidator } = jest.requireActual(
    '@modelcontextprotocol/server/validators/cf-worker',
  );
  return { AjvJsonSchemaValidator };
});

const trip = {
  type: 'object',
  properties: {
    city: { type: 'string', pattern: '^[^,]+(,\\s*[^,]+)*$' },
    stops: { type: 'array', items: { type: 'object', required: ['name'] } },
  },
  required: ['city'],
};

describe('compileJsonSchemaCheck with the validator of a browser or a Worker', () => {
  it('checks a value and says where it is wrong', () => {
    const check = compileJsonSchemaCheck(trip);
    expect(check({ city: 'Rome', stops: [{ name: 'Forum' }] })).toBeUndefined();
    expect(check({ city: 5 })).toContainEqual({
      path: ['city'],
      message: 'Instance type "number" is invalid. Expected "string".',
    });
  });

  it('takes an undefined property for a missing one', () => {
    const check = compileJsonSchemaCheck(trip);
    expect(check({ city: 'Rome', stops: undefined })).toBeUndefined();
    expect(check({ city: 'Rome', stops: [{ name: 'Forum', note: undefined }] })).toBeUndefined();
    expect(check({ city: undefined })).toEqual([
      { path: [], message: 'Instance does not have required property "city".' },
    ]);
    expect(check({ city: 'Rome', stops: [{ name: undefined }] })).toContainEqual({
      path: ['stops', 0],
      message: 'Instance does not have required property "name".',
    });
  });

  it('refuses a text that a pattern takes too long to match', () => {
    const cities = (count: number) => Array(count).fill('Rome').join(', ');
    const check = compileJsonSchemaCheck(trip);
    expect(check({ city: cities(500) })).toBeUndefined();
    expect(check({ city: `${cities(20)},` })).toEqual([
      { path: ['city'], message: expect.stringContaining('a text of 119 characters is not matched') },
    ]);
  });

  it('counts the first item of a tuple for `items` too, which it is matched with where it breaks its own schema', () => {
    const check = compileJsonSchemaCheck({ prefixItems: [{ type: 'number' }], items: { pattern: '[a-z]+@' } });

    expect(check([1, 'a@'])).toBeUndefined();
    expect(check(['a'.repeat(21_000)])).toEqual([
      { path: [0], message: expect.stringContaining('a text of 21000 characters is not matched') },
    ]);
  });

  it('checks a value with a schema that has references', () => {
    const reply = { type: 'object', properties: { replies: { type: 'array', items: { $ref: '#/$defs/any' } } } };
    const any = {
      anyOf: [
        { type: 'string', maxLength: 5 },
        { ...reply, required: ['replies'] },
      ],
    };
    const check = compileJsonSchemaCheck({
      type: 'object',
      properties: { thread: { $ref: '#/$defs/any' } },
      $defs: { any },
    });
    const nested = (levels: number, end: unknown) => {
      let thread = end;
      for (let level = 0; level < levels; level++) thread = { replies: ['yes', thread] };
      return { thread };
    };

    expect(check(nested(3, 'done'))).toBeUndefined();
    expect(check(nested(2, 'too long'))).toContainEqual({
      path: ['thread', 'replies', 1, 'replies', 1],
      message: expect.stringContaining('too long'),
    });
  });

  it('checks a value with a schema of several kinds that refer to it', () => {
    const kinds = ['a', 'b', 'c'].map((kind) => ({
      properties: { next: { $ref: '#' }, kind: { const: kind } },
      required: ['kind'],
    }));
    const check = compileJsonSchemaCheck({ type: 'object', anyOf: kinds });

    expect(check({ kind: 'a', next: { kind: 'b', next: { kind: 'c' } } })).toBeUndefined();
    expect(check({ kind: 'a', next: { kind: 'b', next: { kind: 'd' } } })).toContainEqual({
      path: ['next', 'next', 'kind'],
      message: 'Instance does not match "a".',
    });
  });

  it('asks for one item that `contains` takes, also beside maxContains', () => {
    const list = { type: 'array', contains: { type: 'number' }, maxContains: 2 };
    const check = compileJsonSchemaCheck({ properties: { list, contains: {}, maxContains: {} } });

    expect(check({ list: [1, 'a'] })).toBeUndefined();
    expect(check({ list: ['a'] })?.length).toBeGreaterThan(0);
    expect(check({ list: [1, 2, 3] })?.length).toBeGreaterThan(0);
    expect(compileJsonSchemaCheck({ ...list, minContains: 0 })(['a'])).toBeUndefined();
  });

  it('refuses a schema with $dynamicRef, which it would take any value for', () => {
    const $defs = { node: { $dynamicAnchor: 'node', type: 'object' } };

    expect(() => compileJsonSchemaCheck({ $defs, properties: { a: { $dynamicRef: '#node' } } })).toThrow(
      'A JSON Schema with the $dynamicRef "#node" cannot be checked in a Worker or a browser. Refer to the schema with $ref.',
    );
    expect(compileJsonSchemaCheck({ properties: { $dynamicRef: { const: { $dynamicRef: 1 } } } })({})).toBeUndefined();
  });

  it('reads the outputSchema of an answer in the same way', () => {
    const { getValidator } = answerValidatorOf('The remote app "crm"', { debug: jest.fn(), warn: jest.fn() });
    const list = { type: 'object', properties: { list: { contains: { type: 'number' }, maxContains: 2 } } };

    expect(getValidator(list)({ list: [1] })).toMatchObject({ valid: true });
    expect(getValidator(list)({ list: [] })).toMatchObject({ valid: false });
  });

  it('refuses a schema with a $dynamicRef that is no text, also for the answers of a remote tool', () => {
    const warn = jest.fn();
    const { getValidator } = answerValidatorOf('The remote app "crm"', { debug: jest.fn(), warn });
    const refusal = expect.objectContaining({
      code: 'ENTRY_SCHEMA_INVALID',
      message: 'The $dynamicRef of a JSON Schema must be a text.',
    });

    for (const $dynamicRef of [5, null, ['cannot be checked']]) {
      const schema = { type: 'object', properties: { value: { $dynamicRef } } };
      expect(() => compileJsonSchemaCheck(schema)).toThrow(refusal);
      expect(() => getValidator(schema)).toThrow(refusal);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['a $dynamicRef', { $dynamicRef: '#item' }, 'A JSON Schema with the $dynamicRef "#item" cannot be checked'],
    ['a $ref that leads nowhere', { $ref: '#/$defs/missing' }, 'Unresolved $ref "#/$defs/missing"'],
  ])('gives on an answer for an outputSchema with %s, with one warning', (_name, value, reason) => {
    const warn = jest.fn();
    const { getValidator } = answerValidatorOf('The remote app "crm"', { debug: jest.fn(), warn });
    const $defs = { item: { $dynamicAnchor: 'item', type: 'string' } };
    const check = getValidator({ $defs, type: 'object', properties: { value } });

    expect([check({ value: 1 }), check({ value: 2 })]).toEqual([
      { valid: true, data: { value: 1 } },
      { valid: true, data: { value: 2 } },
    ]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining(`are not checked with its output schema: ${reason}`)]]);
  });

  it.each(['example', 'default', 'x-form'])(
    'takes a $dynamicRef in %s for one only where a $ref leads there',
    (keyword) => {
      const schema = { properties: { a: { type: 'string' } }, [keyword]: { $dynamicRef: '#node' } };
      const check = compileJsonSchemaCheck(schema);

      expect(check({ a: 'b' })).toBeUndefined();
      expect(check({ a: 1 })?.length).toBeGreaterThan(0);
      expect(() => compileJsonSchemaCheck({ ...schema, items: { $ref: `#/${keyword}` } })).toThrow(
        'A JSON Schema with the $dynamicRef "#node" cannot be checked in a Worker or a browser.',
      );
    },
  );

  it.each(['x-form', 'example', 'default'])(
    'takes a $dynamicRef in %s for one beside a $ref that is not followed',
    (keyword) => {
      const refusal = 'A JSON Schema with the $dynamicRef "#node" cannot be checked in a Worker or a browser.';
      const held = { [keyword]: { $dynamicRef: '#node' } };
      const $defs = { other: { $anchor: 'other', type: 'string' } };
      const properties = { a: { $ref: '#other' }, b: { $ref: `#/${keyword}` } };

      expect(() => compileJsonSchemaCheck({ $defs, properties, ...held })).toThrow(refusal);
      expect(() => compileJsonSchemaCheck({ items: { $ref: 'https://example.com/other' }, ...held })).toThrow(refusal);
    },
  );

  it('takes the name of a property for a name beside a $ref that is not followed', () => {
    const items = { $ref: 'https://example.com/other' };

    expect(() => compileJsonSchemaCheck({ items, properties: { $dynamicRef: true } })).not.toThrow();
    expect(() => compileJsonSchemaCheck({ items, dependentRequired: { $dynamicRef: ['a'] } })).not.toThrow();
  });

  it.each([
    ['dependentRequired', {}],
    ['dependencies', { $schema: 'http://json-schema.org/draft-07/schema#' }],
  ])('takes the names of %s for names', (keyword, dialect) => {
    const names = { $dynamicRef: ['a'], contains: ['b'], maxContains: ['b'] };
    const check = compileJsonSchemaCheck({ ...dialect, type: 'object', [keyword]: names });

    expect(check({ $dynamicRef: 1, a: 1, minContains: 1 })).toBeUndefined();
    expect(check({ $dynamicRef: 1 })?.length).toBeGreaterThan(0);
    expect(check({ contains: 1 })?.length).toBeGreaterThan(0);
  });
});
