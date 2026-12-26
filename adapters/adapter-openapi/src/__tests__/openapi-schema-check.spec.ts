/** The JSON Schema forms a check reads, and the keywords it names as left out. */
import {
  checkValue,
  compileSchemaCheck,
  declaredPropertyNames,
  uncheckedSchemaKeywords,
} from '../openapi.schema-check';

type Json = Record<string, unknown>;

function accepts(schema: Json, value: unknown): boolean {
  return checkValue(compileSchemaCheck(schema).schema, value).ok;
}

const id = '23e4567-e89b-12d3-a456-426614174000';
const line = { $ref: '#/$defs/line' };
const $defs = { line: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] } };

describe('compileSchemaCheck', () => {
  it.each<[string, Json, unknown, unknown]>([
    ['limits without a type', { properties: { amount: { maximum: 10 } } }, { amount: 5 }, { amount: 11 }],
    ['limits without a type, for another type', { maximum: 10 }, 'eleven', 11],
    [
      'limits beside a $ref',
      { $defs, ...line, properties: { count: { type: 'integer' } } },
      { sku: 'a', count: 1 },
      { sku: 'a', count: 'b' },
    ],
    ['a limit beside an enum', { enum: ['a', 'bbbb'], maxLength: 3 }, 'a', 'bbbb'],
    ['a type beside a const', { const: 1, type: 'integer' }, 1, 2],
    ['a type beside an enum that lists other values too', { type: 'string', enum: ['latest', 2] }, 'latest', 2],
    ['anyOf beside allOf', { allOf: [{ minLength: 2 }], anyOf: [{ pattern: '^a' }, { pattern: '^b' }] }, 'ab', 'cc'],
    ['a required name that is not declared', { type: 'object', required: ['id'] }, { id: 1 }, {}],
    ['a length without items', { type: 'array', maxItems: 1 }, [1], [1, 2]],
    ['a length beside prefixItems', { prefixItems: [{}], minItems: 1 }, ['a'], []],
    ['the draft-04 exclusive flag', { type: 'number', minimum: 0, exclusiveMinimum: true }, 1, 0],
    [
      'draft-04 items by position',
      { type: 'array', items: [{ type: 'string' }, { type: 'number' }] },
      ['a', 1],
      [1, 'a'],
    ],
    ['not: {}', { properties: { old: { not: {} } } }, {}, { old: 1 }],
    ['dependentRequired', { dependentRequired: { card: ['cvc'] } }, { card: 1, cvc: 2 }, { card: 1 }],
    ['dependentSchemas', { dependentSchemas: { card: { required: ['cvc'] } } }, { cvc: 2 }, { card: 1 }],
    [
      'draft-07 dependencies',
      { dependencies: { card: ['cvc'], cvc: { maxProperties: 2 } } },
      { card: 1, cvc: 2 },
      { card: 1 },
    ],
    [
      'unevaluatedProperties of one schema',
      { properties: { id: {} }, unevaluatedProperties: false },
      { id: 1 },
      { ip: 1 },
    ],
    ['unevaluatedItems of one schema', { prefixItems: [{}], unevaluatedItems: false }, [1], [1, 2]],
    [
      'propertyNames in a combination',
      { allOf: [{ type: 'object', propertyNames: { maxLength: 2 } }, { type: 'object' }] },
      { ab: 1 },
      { abc: 1 },
    ],
    [
      'closed patternProperties in a combination',
      {
        allOf: [{ type: 'object', patternProperties: { '^x-': {} }, additionalProperties: false }, { type: 'object' }],
      },
      { 'x-id': 1 },
      { id: 1 },
    ],
    [
      'a closed object in an anyOf',
      { anyOf: [{ properties: { id: {} }, additionalProperties: false }] },
      { id: 1 },
      { ip: 1 },
    ],
    [
      'a schema that refers to itself',
      { properties: { child: { $ref: '#' }, id: { type: 'string' } } },
      { child: { id: 'a' } },
      { child: { id: 1 } },
    ],
    ['a $ref with an escaped name', { $ref: '#/$defs/a~1b%20c', $defs: { 'a/b c': { type: 'string' } } }, 'a', 1],
  ])('checks %s', (_form, schema, accepted, refused) => {
    expect(uncheckedSchemaKeywords(schema)).toEqual([]);
    expect(accepts(schema, accepted)).toBe(true);
    expect(accepts(schema, refused)).toBe(false);
  });

  it.each<[string, Json, string[]]>([
    ['not', { not: { type: 'string' } }, ['/not']],
    ['if with then', { if: { required: ['a'] }, then: { required: ['b'] } }, ['/if']],
    ['a $ref outside the document', { properties: { a: { $ref: 'other.json#/a' } } }, ['/properties/a/$ref']],
    ['a $ref that names nothing', { items: { $ref: '#/$defs/none' } }, ['/items/$ref']],
    ['an unknown type', { properties: { 'a/b': { type: 'text' } } }, ['/properties/a~1b/type']],
    ['a pattern no regular expression reads', { pattern: '(' }, ['/pattern']],
    [
      'a type that no value of its enum has',
      { properties: { v: { type: 'string', enum: [1, 2] } } },
      ['/properties/v/type'],
    ],
    ['a type that its const does not have', { type: 'integer', const: '1' }, ['/type']],
    ['a type that the only value of its enum, null, does not have', { type: 'string', enum: [null] }, ['/type']],
    [
      'unevaluatedProperties of combined schemas',
      { allOf: [{}], unevaluatedProperties: false },
      ['/unevaluatedProperties'],
    ],
  ])('names %s as unchecked', (_form, schema, pointers) => {
    expect(uncheckedSchemaKeywords(schema)).toEqual(pointers);
    expect(compileSchemaCheck(schema).unchecked).toEqual(pointers);
  });

  it('checks everything beside a keyword it leaves out', () => {
    const schema = {
      type: 'object',
      properties: { id: { type: 'string', not: { const: 'x' }, maxLength: 3 }, amount: { type: 'number' } },
      required: ['id'],
    };

    expect(uncheckedSchemaKeywords(schema)).toEqual(['/properties/id/not']);
    expect(accepts(schema, { id: 'abc', amount: 1 })).toBe(true);
    expect(accepts(schema, { id: 'abcd' })).toBe(false);
    expect(accepts(schema, { id: 'abc', amount: '1' })).toBe(false);
    expect(accepts(schema, {})).toBe(false);
  });

  it.each([
    ['an enum', { type: 'string', enum: [1, 2], default: 2 }, 2],
    ['a const', { type: 'string', const: true, default: true }, true],
  ])('takes the values %s lists when none has the type beside it, and its default', (_keyword, version, listed) => {
    const { schema } = compileSchemaCheck({ type: 'object', properties: { version } });

    expect(checkValue(schema, {})).toEqual({ ok: true, value: { version: listed } });
    expect(checkValue(schema, { version: listed })).toEqual({ ok: true, value: { version: listed } });
    expect(checkValue(schema, { version: 3 }).ok).toBe(false);
  });

  it.each([
    ['nullable', { type: 'string', nullable: true }],
    ['a list of types', { type: ['string', 'null'] }],
  ])('takes the values of an enum that lists null and none of the type beside it, with %s', (_form, type) => {
    const level = { ...type, enum: [1, 2, null] };
    const declared = { type: 'object', properties: { level, usual: { ...level, default: 1 } } };
    const { schema, unchecked } = compileSchemaCheck(declared);

    expect(unchecked).toEqual(['/properties/level/type', '/properties/usual/type']);
    expect(checkValue(schema, {})).toEqual({ ok: true, value: { usual: 1 } });
    expect(checkValue(schema, { level: 2, usual: null })).toEqual({ ok: true, value: { level: 2, usual: null } });
    expect(checkValue(schema, { level: 3 }).ok).toBe(false);
  });

  it('checks the type beside an enum that lists null and a value of the type, or null alone', () => {
    const some = { type: ['string', 'null'], enum: ['a', 1, null] };
    const none = { type: ['string', 'null'], enum: [null] };

    expect(uncheckedSchemaKeywords({ properties: { some, none } })).toEqual([]);
    expect([accepts(some, 'a'), accepts(some, null), accepts(some, 1)]).toEqual([true, true, false]);
    expect([accepts(none, null), accepts(none, 'a')]).toEqual([true, false]);
  });

  it('reads past a keyword named __proto__', () => {
    const schema = JSON.parse('{ "type": "string", "__proto__": { "$ref": "#/none", "enum": [1] } }');

    expect(uncheckedSchemaKeywords(schema)).toEqual([]);
    expect(accepts(schema, 'abc')).toBe(true);
    expect(accepts(schema, 1)).toBe(false);
  });

  it('takes a value that matches a branch of a oneOf which lost a keyword, and one more branch', () => {
    const schema = { oneOf: [{ type: 'string', not: { const: 'a' } }, { const: 'a' }] };

    expect(accepts(schema, 'a')).toBe(true);
    expect(accepts(schema, 1)).toBe(false);
  });

  it('leaves out maxContains with a keyword of its contains, which then matches more items', () => {
    const schema = { type: 'array', contains: { type: 'string', not: { const: 'a' } }, maxContains: 1 };

    expect(uncheckedSchemaKeywords(schema).sort()).toEqual(['/contains/not', '/maxContains']);
    expect(accepts(schema, ['a', 'b'])).toBe(true);
    expect(accepts(schema, [1])).toBe(false);
  });

  it('takes the properties of a schema that extends a closed one, and names the keyword', () => {
    const schema = {
      allOf: [{ properties: { id: {} }, additionalProperties: false }, { properties: { amount: { type: 'number' } } }],
    };

    expect(uncheckedSchemaKeywords(schema)).toEqual(['/allOf/0/additionalProperties']);
    expect(accepts(schema, { id: 1, amount: 2 })).toBe(true);
    expect(accepts(schema, { id: 1, amount: 2, note: 3 })).toBe(false);
  });

  it('leaves out a pattern whose matching time can grow out of proportion to the value, and matches the others', () => {
    const schema = { properties: { a: { pattern: '^(a+)+$' }, b: { pattern: '^b' } } };
    const { schema: check, unchecked } = compileSchemaCheck(schema);

    expect(unchecked).toEqual(['/properties/a/pattern']);
    expect(checkValue(check, { a: 'x', b: 'b' }).ok).toBe(true);
    expect(checkValue(check, { b: 'x' }).ok).toBe(false);
  });

  it.each<[string, Json, unknown, unknown]>([
    ['a class of letters', { type: 'string', pattern: '^\\p{Lu}\\p{L}+$' }, 'Zoë', 'zoë'],
    ['a character outside the first plane', { type: 'string', pattern: '^.{2}$' }, '😀😀', '😀'],
    ['a pattern without a type', { pattern: '^\\p{L}+$' }, 'é', '1'],
    [
      'a pattern beside a $ref',
      { $ref: '#/$defs/a', pattern: 'é$', $defs: { a: { pattern: '^\\p{Lu}' } } },
      'Éé',
      'éé',
    ],
    ['a pattern beside a format', { type: 'string', format: 'uuid', pattern: '^\\p{Lu}' }, `A${id}`, `a${id}`],
    ['a pattern in an anyOf', { anyOf: [{ pattern: '^\\p{L}$' }, { pattern: '^-$' }] }, 'é', '1'],
    ['a pattern with a default', { type: ['string', 'null'], pattern: '^\\p{L}$', default: 'é' }, 'è', '1'],
    ['a pattern of names', { patternProperties: { '^\\p{L}+$': { type: 'number' } } }, { é: 1 }, { é: 'one' }],
    [
      'the names a closed object takes',
      { properties: { id_1: {} }, patternProperties: { '^\\p{L}+$': {} }, additionalProperties: false },
      { id_1: 1, é: 2 },
      { id_2: 1 },
    ],
    [
      'the names a closed object takes, beside propertyNames',
      { patternProperties: { '^\\p{L}+$': {} }, additionalProperties: false, propertyNames: { maxLength: 2 } },
      { éé: 1 },
      { ééé: 1 },
    ],
  ])('reads patterns with Unicode: %s', (_form, schema, accepted, refused) => {
    expect(uncheckedSchemaKeywords(schema)).toEqual([]);
    expect(accepts(schema, accepted)).toBe(true);
    expect(accepts(schema, refused)).toBe(false);
  });

  it('still reads a pattern that is a regular expression only without Unicode', () => {
    const schema = { type: 'string', pattern: '^[\\w-.]+\\@[a-z]+$' };

    expect(uncheckedSchemaKeywords(schema)).toEqual([]);
    expect(accepts(schema, 'a-b.c@example')).toBe(true);
    expect(accepts(schema, 'a b@example')).toBe(false);
  });

  it('leaves out, by itself, a pattern that is a regular expression only with Unicode', () => {
    const pattern = '^[\\u0020-\\uD7FF\\uD800\\uDC00-\\uDBFF\\uDFFF]*$';
    const schema = { type: 'object', properties: { note: { type: 'string', pattern } }, required: ['note'] };

    expect(uncheckedSchemaKeywords(schema)).toEqual(['/properties/note/pattern']);
    expect(accepts(schema, { note: 'a' })).toBe(true);
    expect(accepts(schema, { note: 1 })).toBe(false);
  });

  it('leaves out a pattern whose matching time can grow out of proportion when it is read with Unicode', () => {
    expect(uncheckedSchemaKeywords({ type: 'string', pattern: '^\\p{L}+\\p{Lu}+$' })).toEqual(['/pattern']);
  });

  it('matches a required name of any length with the patterns of property names', () => {
    const name = 'x'.repeat(50_001);
    const schema = { patternProperties: { '^x': {} }, additionalProperties: false, required: [name] };

    expect(accepts(schema, { [name]: 1 })).toBe(true);
    expect(accepts(schema, {})).toBe(false);
  });

  it('leaves out such a pattern of property names too, with the names it decides about', () => {
    const schema = { patternProperties: { '^(a+)+$': {}, '^b': {} }, additionalProperties: false, required: ['ab'] };

    expect(uncheckedSchemaKeywords(schema)).toEqual(['/patternProperties/^(a+)+$', '/additionalProperties']);
    expect(accepts(schema, { ab: 1, c: 2 })).toBe(true);
    expect(accepts(schema, { c: 2 })).toBe(false);
  });

  it('refuses a schema that is not JSON', () => {
    const schema: Json = {};
    schema['self'] = schema;

    expect(() => compileSchemaCheck(schema)).toThrow(/circular/i);
  });
});

describe('checkValue', () => {
  const misfit = { path: [], message: 'the value does not fit every part of its schema' };

  it('returns the value with the defaults of the schema, and every other property', () => {
    const { schema } = compileSchemaCheck({ type: 'object', properties: { limit: { type: 'integer', default: 20 } } });

    expect(checkValue(schema, { page: 2 })).toEqual({ ok: true, value: { limit: 20, page: 2 } });
  });

  const $ref = '#/$defs/order';
  const order = { type: 'string', enum: ['asc', 'desc'] };

  it.each<[string, Json]>([
    ['a type', { type: 'string' }],
    ['an enum', { enum: ['asc', 'desc'] }],
    ['a const', { const: 'asc' }],
    ['a $ref', { $ref }],
    ['allOf', { allOf: [{}, { $ref }] }],
    ['anyOf', { anyOf: [{ type: 'integer' }, { $ref }] }],
    ['oneOf', { oneOf: [{ type: 'integer' }, { $ref }] }],
  ])('reads a default of null as no default where %s takes no null', (_keyword, sort) => {
    const { schema } = compileSchemaCheck({
      $defs: { order },
      type: 'object',
      properties: { sort: { ...sort, default: null } },
    });

    expect(checkValue(schema, {})).toEqual({ ok: true, value: {} });
    expect(checkValue(schema, { sort: 'asc' })).toEqual({ ok: true, value: { sort: 'asc' } });
    expect(checkValue(schema, { sort: null }).ok).toBe(false);
  });

  it.each<[string, Json]>([
    ['no type', {}],
    ['a list of types', { type: ['string', 'null'] }],
    ['an enum that lists it', { type: ['string', 'null'], enum: ['asc', null] }],
    ['a branch of anyOf', { anyOf: [{ $ref }, { type: 'null' }] }],
    ['a schema that refers to itself', { anyOf: [{ type: 'null' }, { type: 'array', items: { $ref: '#' } }] }],
  ])('fills in a default of null where %s takes null', (_form, sort) => {
    const { schema } = compileSchemaCheck({
      $defs: { order },
      type: 'object',
      properties: { sort: { ...sort, default: null } },
    });

    expect(checkValue(schema, {})).toEqual({ ok: true, value: { sort: null } });
  });

  it.each([
    ['with a type', { type: 'object' }],
    ['without a type', {}],
  ])('names the place and the reason of each problem, in a schema %s', (_case, type) => {
    const lineSchema = {
      ...type,
      properties: { sku: { type: 'string', maxLength: 2 }, count: { ...type, required: ['of'] } },
    };
    const { schema } = compileSchemaCheck({ ...type, properties: { line: lineSchema } });

    expect(checkValue(schema, { line: { sku: 1, count: {} } })).toEqual({
      ok: false,
      problems: [
        { path: ['line', 'sku'], message: 'Invalid input: expected string, received number' },
        { path: ['line', 'count', 'of'], message: expect.any(String) },
      ],
    });
  });

  it('names the place of a union no branch of which takes the value', () => {
    const { schema } = compileSchemaCheck({ properties: { id: { anyOf: [{ type: 'string' }, { type: 'number' }] } } });

    expect(checkValue(schema, { id: true })).toEqual({
      ok: false,
      problems: [{ path: ['id'], message: 'Invalid input' }],
    });
  });

  it('refuses a value for which the schema has two defaults', () => {
    const withDefault = (value: number) => ({ properties: { limit: { type: 'integer', default: value } } });
    const { schema } = compileSchemaCheck({ allOf: [withDefault(1), withDefault(2)] });

    expect(checkValue(schema, {})).toEqual({ ok: false, problems: [misfit] });
    expect(checkValue(schema, { limit: 3 })).toEqual({ ok: true, value: { limit: 3 } });
  });

  it('refuses a list that is shorter than its positions and its least length', () => {
    const { schema } = compileSchemaCheck({ prefixItems: [{}], minItems: 2 });

    expect(checkValue(schema, [])).toEqual({ ok: false, problems: [misfit] });
    expect(checkValue(schema, ['a', 'b'])).toEqual({ ok: true, value: ['a', 'b'] });
  });
});

describe('declaredPropertyNames', () => {
  it('names the properties of a schema and of those it applies to the same value', () => {
    const document = {
      $defs: { ...$defs, item: { ...line, anyOf: [{ properties: { note: { properties: { deep: {} } } } }] } },
    };

    expect(declaredPropertyNames(document, { $ref: '#/$defs/item' }).sort()).toEqual(['note', 'sku']);
    expect(declaredPropertyNames(document, undefined)).toEqual([]);
  });
});
