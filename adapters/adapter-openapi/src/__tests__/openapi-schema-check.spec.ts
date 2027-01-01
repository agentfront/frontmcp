/** The JSON Schema forms a check reads, and the keywords it names as left out. */
import {
  checkValue,
  compileAnswerCheck,
  compileSchemaCheck,
  countSchemaCheck,
  declaredPropertyNames,
  SchemaPartsError,
  SchemaPartsMeter,
  uncheckedSchemaKeywords,
} from '../openapi.schema-check';

type Json = Record<string, unknown>;

function accepts(schema: Json, value: unknown): boolean {
  return checkValue(compileSchemaCheck(schema).schema, value).ok;
}

/** The problem of a text that a pattern takes too long to match. */
const tooLong = (length: number, what = 'a text') => ({
  path: [] as (string | number)[],
  message: expect.stringMatching(new RegExp(`^${what} of ${length} characters is not matched with the pattern `)),
});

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
    [
      'a $ref that leads back to itself',
      { items: { $ref: '#/$defs/A' }, $defs: { A: { allOf: [{ $ref: '#/$defs/A' }] } } },
      ['/$defs/A/allOf/0/$ref'],
    ],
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

  it('leaves out a $ref to # in a part of a document, but not one to a definition', () => {
    const properties = { child: { $ref: '#' }, name: { $ref: '#/properties/line' }, line };
    const schema = { type: 'object', properties, $defs };

    expect(compileSchemaCheck(schema).unchecked).toEqual([]);
    const { schema: check, unchecked } = compileSchemaCheck(schema, false);
    expect(unchecked).toEqual(['/properties/child/$ref', '/properties/name/$ref']);
    expect(checkValue(check, { child: 1, name: 1, line: { sku: 'a' } }).ok).toBe(true);
    expect(checkValue(check, { line: {} }).ok).toBe(false);
  });

  it('reads definitions with a oneOf each, that hold each other, once, beside a $ref left out', () => {
    const names = Array.from({ length: 1_500 }, (_, index) => `Block${index}`);
    const block = { properties: { content: { oneOf: [{ type: 'string' }, { $ref: '#/$defs/Any' }] } } };
    const $defs = {
      Any: { anyOf: names.map((name) => ({ $ref: `#/$defs/${name}` })) },
      ...Object.fromEntries(names.map((name) => [name, block])),
    };
    const properties = { content: { $ref: '#/$defs/Any' }, customer: { $ref: './crm.json#/Customer' } };
    const started = performance.now();

    expect(uncheckedSchemaKeywords({ properties, $defs })).toEqual(['/properties/customer/$ref']);
    expect(performance.now() - started).toBeLessThan(2_000);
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

  const weakened = { type: 'string', not: { const: 'a' } };
  it.each<[string, Json]>([
    ['', { oneOf: [weakened, { const: 'a' }] }],
    [' in a definition', { oneOf: [{ $ref: '#/$defs/A' }, { const: 'a' }], $defs: { A: weakened } }],
  ])('takes a value that matches a branch of a oneOf which lost a keyword%s, and one more branch', (_where, schema) => {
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

  it.each<[string, Json]>([
    ['no patterns', {}],
    ['an empty list of patterns', { patternProperties: {} }],
    ['a pattern that matches none of its names', { patternProperties: { '^x-': {} } }],
  ])('takes in a closed object with %s the names that it and the schemas beside it declare', (_what, patterns) => {
    const closed = { properties: { id: { type: 'string' } }, additionalProperties: false, ...patterns };
    const schema = { allOf: [closed, { properties: { amount: { type: 'number' } } }] };

    expect(uncheckedSchemaKeywords(schema)).toEqual(['/allOf/0/additionalProperties']);
    expect(accepts(schema, { id: 'a', amount: 2 })).toBe(true);
    expect(accepts(schema, { id: 1 })).toBe(false);
    expect(accepts(schema, { amount: 'x' })).toBe(false);
    expect(accepts(schema, { note: 3 })).toBe(false);
    // A name that is required and not declared is refused as any other
    expect(accepts({ ...closed, required: ['id'] }, { id: 'a' })).toBe(true);
    expect(accepts({ ...closed, required: ['note'] }, { id: 'a', note: 3 })).toBe(false);
  });

  it('takes the properties of each schema that refers to one closed schema, and no others', () => {
    const shared = { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false };
    const beside = (name: string) => ({ $ref: '#/$defs/shared', properties: { [name]: { type: 'number' } } });
    const schema = { properties: { one: beside('a'), other: beside('b'), same: beside('a') }, $defs: { shared } };

    expect(accepts(schema, { one: { id: 'x', a: 1 }, other: { id: 'x', b: 1 }, same: { a: 1 } })).toBe(true);
    expect(accepts(schema, { one: { b: 1 } })).toBe(false);
    expect(accepts(schema, { other: { a: 1 } })).toBe(false);
    expect(accepts(schema, { same: { id: 1 } })).toBe(false);
    expect(accepts(schema, { one: { a: 'x' } })).toBe(false);
  });

  it('takes in each closed branch of an allOf what the others declare, also where one declares it twice', () => {
    const closed = (...names: string[]) => ({
      properties: Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
      additionalProperties: false,
    });
    const schema = {
      properties: { d: {} },
      allOf: [closed('a', 'b'), closed('b', 'c'), { anyOf: [closed('e'), closed('f')] }],
    };

    expect(accepts(schema, { a: 'x', b: 'x', c: 'x', d: 1, e: 'x' })).toBe(true);
    expect(accepts(schema, { b: 1 })).toBe(false);
    expect(accepts(schema, { g: 'x' })).toBe(false);
    // Neither branch of the anyOf takes what only the other one declares
    expect(accepts(schema, { e: 'x', f: 'x' })).toBe(false);
  });

  it('reads one schema once for all references to it, whatever stands beside them', () => {
    const properties = Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`p${index}`, { type: 'string' }]));
    const references = Object.fromEntries(
      Array.from({ length: 400 }, (_, index) => [
        `r${index}`,
        { $ref: '#/$defs/shared', properties: { [`own${index}`]: { type: 'number' } } },
      ]),
    );
    const schema = { properties: references, $defs: { shared: { type: 'object', properties } } };

    expect(accepts(schema, { r7: { p1: 'x', own7: 1 } })).toBe(true);
    expect(accepts(schema, { r7: { p1: 1 } })).toBe(false);
    expect(accepts(schema, { r7: { own7: 'x' } })).toBe(false);

    const closed = { ...schema, $defs: { shared: { type: 'object', properties, additionalProperties: false } } };
    expect(() => compileSchemaCheck(closed)).toThrow(SchemaPartsError);
    expect(() => compileSchemaCheck(closed)).toThrow('The schema repeats more than 100000 parts: a closed object');
  });

  it.each<[string, (size: number) => Json]>([
    [
      'names matched with patterns',
      (size) => ({
        type: 'object',
        patternProperties: Object.fromEntries(Array.from({ length: size }, (_, index) => [`^a${index}`, {}])),
        required: Array.from({ length: size }, (_, index) => `b${index}`),
      }),
    ],
    [
      'a schema of additional properties, written out for each required name',
      (size) => ({
        type: 'object',
        required: Array.from({ length: size }, (_, index) => `b${index}`),
        additionalProperties: { anyOf: Array.from({ length: size }, () => ({ type: 'string' })) },
      }),
    ],
  ])('counts to the limit of a schema: %s', (_what, schemaOf) => {
    const { schema } = compileSchemaCheck(schemaOf(2));

    expect(checkValue(schema, { b0: 'x', b1: 'x' }).ok).toBe(true);
    expect(checkValue(schema, { b0: 'x' }).ok).toBe(false);
    expect(() => compileSchemaCheck(schemaOf(400))).toThrow(SchemaPartsError);
  });

  it.each<[string, Json, unknown, string]>([
    ['numbers', { enum: [1, 2, 3] }, 4, 'Invalid option: expected one of 1|2|3'],
    ['numbers of a type', { type: 'integer', enum: [1, 2] }, 'x', 'Invalid option: expected one of 1|2'],
    ['texts and null', { enum: ['a', null] }, 'b', 'Invalid option: expected one of "a"|null'],
    ['one text', { const: 'a' }, 'b', 'Invalid input: expected "a"'],
  ])('names the values of a list of %s for the first item it refuses', (_what, items, refused, message) => {
    const { schema } = compileSchemaCheck({ type: 'array', items });

    expect(checkValue(schema, [refused, refused])).toEqual({
      ok: false,
      problems: [{ path: [0], message }],
    });
  });

  it('keeps a branch of a oneOf closed, however long it takes to match the names beside it', () => {
    const names = Array.from(
      { length: 30 },
      (_, index) => `internationalizati${String.fromCharCode(97 + (index % 26))}${index}`,
    );
    const kind = { required: ['kind'], properties: { kind: { type: 'string' } } };
    const patternProperties = { '^[a-z]+\\d*$': {}, '^([a-z]+-?)+_$': {} };
    const schema = {
      properties: Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
      oneOf: [
        { ...kind, patternProperties, additionalProperties: false },
        { ...kind, required: ['kind', 'A'] },
      ],
    };

    expect(uncheckedSchemaKeywords(schema)).toEqual([]);
    expect(accepts(schema, { kind: 'a' })).toBe(true);
    expect(accepts(schema, { kind: 'a', A: 1 })).toBe(true);
    expect(accepts({ ...schema, oneOf: [schema.oneOf[0], kind] }, { kind: 'a' })).toBe(false);
  });

  it('checks a pattern that can take a text in more than one way, beside the others', () => {
    const schema = { properties: { a: { pattern: '^(a+)+$' }, b: { pattern: '^b' } } };
    const { schema: check, unchecked } = compileSchemaCheck(schema);

    expect(unchecked).toEqual([]);
    expect(checkValue(check, { a: 'aaa', b: 'b' }).ok).toBe(true);
    expect(checkValue(check, { a: 'x', b: 'b' }).ok).toBe(false);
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

  it('counts what a pattern takes when it is read with Unicode', () => {
    const { schema, unchecked } = compileSchemaCheck({ type: 'string', pattern: '^(\\p{L}|\\p{Lu})*$' });

    expect(unchecked).toEqual([]);
    expect(checkValue(schema, '\u00c9t\u00e9').ok).toBe(true);
    expect(checkValue(schema, `${'\u00c9'.repeat(28)}!`)).toEqual({ ok: false, problems: [tooLong(29)] });
  });

  it('matches a required name of any length with the patterns of property names', () => {
    const name = 'x'.repeat(50_001);
    const schema = { patternProperties: { '^x': {} }, additionalProperties: false, required: [name] };

    expect(accepts(schema, { [name]: 1 })).toBe(true);
    expect(accepts(schema, {})).toBe(false);
  });

  describe('a property name that patterns are matched with', () => {
    const forms: [string, (patternProperties: Json) => Json][] = [
      ['of a closed object', (patternProperties) => ({ patternProperties, additionalProperties: false })],
      ['of an open object', (patternProperties) => ({ patternProperties })],
      ['beside propertyNames', (patternProperties) => ({ patternProperties, propertyNames: { pattern: '^x' } })],
      ['in an allOf', (patternProperties) => ({ allOf: [{ patternProperties }, { type: 'object' }] })],
    ];

    it.each(forms)('is refused where that would take too long: %s', (_form, schemaOf) => {
      const { schema, unchecked } = compileSchemaCheck(schemaOf({ 'x+$': { type: 'number' } }));

      expect(unchecked).toEqual([]);
      expect(checkValue(schema, { ['x'.repeat(5_000)]: 1 }).ok).toBe(true);
      expect(checkValue(schema, { ['x'.repeat(5_000)]: 'one' }).ok).toBe(false);
      expect(checkValue(schema, { [`${'x'.repeat(21_000)}y`]: 1 })).toEqual({
        ok: false,
        problems: [tooLong(21_001, 'a property name')],
      });
    });

    it.each(forms)('has any length where the time is in proportion to it: %s', (_form, schemaOf) => {
      const schema = schemaOf({ '^x+$': { type: 'number' } });

      expect(accepts(schema, { ['x'.repeat(1_000_000)]: 1 })).toBe(true);
      expect(accepts(schema, { ['x'.repeat(1_000_000)]: 'one' })).toBe(false);
    });

    it.each<[string, Json]>([
      ['a list', { type: 'object', propertyNames: { enum: ['id'] } }],
      ['a limit of the schema itself', { type: 'object', propertyNames: { maxLength: 1024 } }],
      ['a pattern of the names', { type: 'object', propertyNames: { pattern: '^y+$' } }],
      ['a closed object', { patternProperties: { '^x+$': {} }, additionalProperties: false }],
    ])('is named as it is where something else refuses it: %s', (_kind, schema) => {
      const name = `${'x'.repeat(1_024)}y`;

      expect(checkValue(compileSchemaCheck(schema).schema, { [name]: 1 })).toEqual({
        ok: false,
        problems: [{ path: [name], message: 'Invalid key in record' }],
      });
    });
  });

  it('refuses a value longer than its maxLength without matching the pattern beside it for long', () => {
    const { schema } = compileSchemaCheck({ type: 'string', maxLength: 5, pattern: 'x+y' });
    const started = performance.now();

    expect(checkValue(schema, 'xxxxy').ok).toBe(true);
    expect(checkValue(schema, 'xxxxx').ok).toBe(false);
    expect(checkValue(schema, 'x'.repeat(200_000))).toEqual({
      ok: false,
      problems: [{ path: [], message: 'a text of 200000 characters is longer than its maxLength of 5' }],
    });
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  describe('a value that a pattern without maxLength is matched with', () => {
    const base64 = '^[A-Za-z0-9+/]*={0,2}$';

    it('has any length where the time is in proportion to it', () => {
      expect(uncheckedSchemaKeywords({ type: 'string', pattern: base64 })).toEqual([]);
      expect(accepts({ type: 'string', pattern: base64 }, 'QUJD'.repeat(250_000))).toBe(true);
      expect(accepts({ type: 'string', pattern: base64 }, `${'QUJD'.repeat(250_000)}!`)).toBe(false);
    });

    it.each<[string, (id: Json) => Json, (text: string) => unknown, string[]]>([
      ['a value', (id) => id, (text) => text, []],
      ['a property', (id) => ({ type: 'object', properties: { id } }), (id) => ({ id }), ['id']],
      ['a branch', (id) => ({ anyOf: [id, { type: 'number' }] }), (text) => text, []],
      ['two schemas of one value', (id) => ({ allOf: [id, { type: 'string', minLength: 1 }] }), (text) => text, []],
      ['a longer maxLength', (id) => ({ ...id, maxLength: 30_000 }), (text) => text, []],
    ])('is refused where that would take too long: %s', (_form, schemaOf, valueOf, path) => {
      const { schema, unchecked } = compileSchemaCheck(schemaOf({ type: 'string', pattern: '[a-z]+@' }));
      const started = performance.now();

      expect(unchecked).toEqual([]);
      expect(checkValue(schema, valueOf(`${'a'.repeat(5_000)}@`)).ok).toBe(true);
      expect(checkValue(schema, valueOf('a'.repeat(5_000))).ok).toBe(false);
      expect(checkValue(schema, valueOf('a'.repeat(21_000)))).toEqual({
        ok: false,
        problems: [{ ...tooLong(21_000), path }],
      });
      expect(performance.now() - started).toBeLessThan(10_000);
    });

    it('is refused in a value with many items too, and by a copy of the schema', () => {
      const { schema } = compileSchemaCheck({
        type: 'object',
        properties: { id: { type: 'string', pattern: '[a-z]+@' }, tags: { type: 'array', items: { type: 'string' } } },
      });
      const tags = Array.from({ length: 5_000 }, () => 'a');
      const refused = { ...tooLong(21_000), path: ['id'] };

      expect(checkValue(schema, { id: 'a@', tags }).ok).toBe(true);
      expect(checkValue(schema, { id: 'a'.repeat(21_000), tags })).toEqual({
        ok: false,
        problems: [refused, { path: [], message: expect.stringMatching(/^the value is large/) }],
      });
      expect(checkValue(schema.describe('A copy'), { id: 'a'.repeat(21_000) })).toEqual({
        ok: false,
        problems: [refused],
      });
    });

    it('adds up with the others of the call', () => {
      const { schema } = compileSchemaCheck({
        type: 'object',
        properties: { to: { type: 'array', items: { type: 'string', pattern: '[a-z]+@' } } },
      });
      const to = (count: number) => ({ to: Array.from({ length: count }, () => `${'a'.repeat(2_000)}!a@`) });

      expect(checkValue(schema, to(10)).ok).toBe(true);
      expect(checkValue(schema, to(100))).toEqual({
        ok: false,
        problems: [{ ...tooLong(2_003), path: ['to', expect.any(Number)] }],
      });
    });

    it.each([
      ['^(?:\\w|\\d)*$', 'abc1', 'abc 1'],
      ['^(?:a|b|ab)*$', 'abba', 'abc'],
      ['^(\\w)\\1$', 'aa', 'ab'],
      ['(?<=ab)c$', 'abc', 'bc'],
    ])('is checked while it is short: %s', (pattern, taken, refused) => {
      expect(uncheckedSchemaKeywords({ type: 'string', pattern })).toEqual([]);
      expect(accepts({ type: 'string', pattern }, taken)).toBe(true);
      expect(accepts({ type: 'string', pattern }, refused)).toBe(false);
    });
  });

  describe('counts the characters of a text, of which an emoji is one', () => {
    const cat = '\u{1F600}';
    const patternProperties = { '^[a-z]+$': {} };
    const lower = { type: 'string', maxLength: 10, pattern: '^[a-z]+$' };

    it.each<[string, Json, unknown]>([
      ['a value', lower, `../${cat.repeat(5)}`],
      ['a property', { type: 'object', properties: { id: lower } }, { id: `../${cat.repeat(5)}` }],
      ['an item', { type: 'array', items: lower }, [cat.repeat(6)]],
      ['a branch', { anyOf: [lower, { type: 'number' }] }, cat.repeat(6)],
      ['a name', { type: 'object', propertyNames: lower }, { [cat.repeat(6)]: 1 }],
      ['a name of a closed object', { patternProperties, additionalProperties: false }, { [cat.repeat(600)]: 1 }],
      [
        'a name of an open object',
        { patternProperties: { x$: { type: 'number' } } },
        { [`${cat.repeat(600)}x`]: 'one' },
      ],
    ])('the pattern beside maxLength decides about %s it does not refuse', (_text, schema, value) => {
      expect(uncheckedSchemaKeywords(schema)).toEqual([]);
      expect(accepts(schema, value)).toBe(false);
    });

    it('in one branch of a oneOf, as in the other', () => {
      const oneOf = [lower, { type: 'string', pattern: cat }];

      expect(accepts({ oneOf }, cat.repeat(6))).toBe(true);
      expect(accepts({ oneOf }, 'abc')).toBe(true);
    });

    it('up to the length, of a value and of a name', () => {
      expect(accepts({ type: 'string', maxLength: 6, pattern: cat }, cat.repeat(6))).toBe(true);
      expect(accepts({ type: 'string', maxLength: 5, pattern: cat }, cat.repeat(6))).toBe(false);
      expect(
        checkValue(compileSchemaCheck({ type: 'string', pattern: `${cat}+$` }).schema, `${cat.repeat(20_000)}!`),
      ).toEqual({
        ok: false,
        problems: [tooLong(20_001)],
      });
    });
  });

  it('checks such a pattern of property names too, and the required names it takes', () => {
    const schema = { patternProperties: { '^(a+)+$': {}, '^b': {} }, additionalProperties: false, required: ['aa'] };

    expect(uncheckedSchemaKeywords(schema)).toEqual([]);
    expect(accepts(schema, { aa: 1, b: 2 })).toBe(true);
    expect(accepts(schema, { aa: 1, c: 2 })).toBe(false);
    expect(accepts(schema, { b: 2 })).toBe(false);
  });

  it('reads a schema whose required name would take too long to match', () => {
    const name = `${'a'.repeat(24)}!`;
    const schema = { patternProperties: { '^(a+)+$': {} }, additionalProperties: false, required: [name] };

    expect(accepts(schema, { [name]: 1 })).toBe(false);
    expect(accepts(schema, { aa: 1 })).toBe(false);
  });

  it('refuses a schema that is not JSON', () => {
    const schema: Json = {};
    schema['self'] = schema;

    expect(() => compileSchemaCheck(schema)).toThrow(/circular/i);
  });
});

describe('countSchemaCheck', () => {
  const objectOf = (properties: Json): Json => ({ type: 'object', properties });
  const address = objectOf({ street: { type: 'string', maxLength: 80 }, zip: { type: 'string', pattern: '^\\d+$' } });
  const count = (schema: Json, isOfAnswers?: boolean): number =>
    countSchemaCheck(schema, new SchemaPartsMeter(1_000, String), isOfAnswers).keptParts;

  it('counts equal parts of a schema once, as they are compiled', () => {
    const other = objectOf({ street: { type: 'string', maxLength: 90 }, zip: { type: 'string', pattern: '^\\d*$' } });
    const [one, equal, unequal] = [{ from: address }, { from: address, to: address }, { from: address, to: other }].map(
      (properties) => count(objectOf(properties)),
    );

    expect(equal - one).toBe(2);
    expect(unequal - one).toBeGreaterThan(10);
  });

  it.each(['properties', 'patternProperties'])(
    'counts what stands beside a $ref in %s like an inline schema',
    (place) => {
      const beside = { default: 'x'.repeat(3_200), title: 'Name' };
      const countWith = (inner: Json) =>
        count({ type: 'object', [place]: { a: inner }, $defs: { T: { type: 'string' } } });
      const reference = { $ref: '#/$defs/T' };
      const added = countWith({ ...reference, ...beside }) - countWith(reference);

      expect(added).toBeGreaterThan(100);
      expect(added).toBe(count({ type: 'string', ...beside }));
    },
  );

  it('counts both checks of an answer whose texts can be too long to match', () => {
    const slow = { type: 'string', pattern: '^(a+)+$' };

    expect(count(slow, true)).toBe(2 * count(slow));
    expect(count(address, true)).toBe(count(address));
  });

  it('names the keywords that are left out, and throws where all schemas together have too many parts', () => {
    const meter = new SchemaPartsMeter(40, (maxParts) => `more than ${maxParts}`);

    expect(countSchemaCheck({ type: 'string', not: { const: 'x' } }, meter).unchecked).toEqual(['/not']);
    countSchemaCheck(address, meter);
    expect(() => [1, 2, 3].map(() => countSchemaCheck(address, meter))).toThrow(new SchemaPartsError('more than 40'));
  });
});

describe('compileAnswerCheck', () => {
  const mail = { type: 'string', pattern: '[a-z]+@' };
  const long = 'a'.repeat(21_000);
  const answers: Json = {
    type: 'object',
    properties: { mail, count: { type: 'number' }, code: { type: 'string', pattern: '^[a-z]+$' } },
    required: ['count'],
  };

  it('checks an answer as compileSchemaCheck does', () => {
    const check = compileAnswerCheck(answers);

    expect(check({ count: 1, mail: 'a@b' })).toEqual({ ok: true, value: { count: 1, mail: 'a@b' } });
    expect(check({ count: 1, mail: 'ab' })).toMatchObject({ ok: false, problems: [{ path: ['mail'] }] });
  });

  it('checks one that takes too long to match with the rest of the schema', () => {
    const check = compileAnswerCheck(answers);
    const unmatched = expect.objectContaining({ pattern: { pattern: mail.pattern, path: '/properties/mail' } });

    expect(check({ count: 1, mail: long, code: 'a' })).toEqual({
      ok: true,
      value: { count: 1, mail: long, code: 'a' },
      unmatched,
    });
    expect(check({ mail: long })).toMatchObject({ ok: false, problems: [{ path: ['count'] }], unmatched });
    expect(check({ count: 1, mail: long, code: 'A' })).toMatchObject({ ok: false, problems: [{ path: ['code'] }] });
  });

  it('checks one with a schema that has an $id or an anchor inside, and an example with an id', () => {
    const address = { $id: 'https://example.com/address.json', $anchor: 'address', example: { id: '#1/a' } };
    const $defs = { address: { ...address, $ref: '#/$defs/mail' }, mail };
    const check = compileAnswerCheck({ ...answers, $defs, properties: { to: { $ref: '#/$defs/address' } } });

    expect(check({ count: 1, to: 'a@b' })).toEqual({ ok: true, value: { count: 1, to: 'a@b' } });
    expect(check({ count: 1, to: 'ab' })).toMatchObject({ ok: false, problems: [{ path: ['to'] }] });
    expect(check({ count: 1, to: long })).toMatchObject({ ok: true, unmatched: { path: ['to'] } });
  });

  it.each<[string, Json, unknown]>([
    ['one of two branches', { oneOf: [mail, { type: 'string' }] }, long],
    ['a second item for maxContains', { type: 'array', contains: mail, maxContains: 1 }, [long, 'a@']],
    [
      'a name with a schema of its own',
      { patternProperties: { 'x+@': { type: 'number' } } },
      { ['x'.repeat(21_000)]: 'a' },
    ],
    [
      'a name of a closed object',
      { patternProperties: { 'x+@': {} }, additionalProperties: false },
      { ['x'.repeat(21_000)]: 1 },
    ],
  ])('does not refuse %s for a pattern that it leaves out', (_name, schema, answer) => {
    expect(compileAnswerCheck(schema)(answer)).toMatchObject({ ok: true, unmatched: expect.anything() });
  });
});

describe('checkValue', () => {
  const misfit = { path: [], message: 'the value does not fit every part of its schema' };

  it('takes a list of many rows, and names the first wrong one', () => {
    const row = {
      type: 'object',
      properties: { id: { type: 'integer' }, name: { type: ['string', 'null'], maxLength: 9 } },
    };
    const { schema } = compileSchemaCheck({ type: 'array', items: row });
    const rows = Array.from({ length: 5_000 }, (_, id): Record<string, unknown> => ({ id, name: 'a', note: null }));
    expect(checkValue(schema, rows)).toEqual({ ok: true, value: rows });

    rows[4_000] = { id: '1' };
    rows[4_500] = { id: '2' };
    expect(checkValue(schema, rows)).toEqual({
      ok: false,
      problems: [
        { path: [4_000, 'id'], message: 'Invalid input: expected number, received string' },
        { path: [], message: 'there can be more problems than the ones named' },
      ],
    });
  });

  it('reads a large union once to find whether it is too large, and counts it', () => {
    const any = { anyOf: Array.from({ length: 1_000 }, (_, index) => ({ type: 'string', minLength: index + 1 })) };
    const properties = (size: number) =>
      Object.fromEntries(Array.from({ length: size }, (_, index) => [`p${index}`, { $ref: '#/$defs/any' }]));
    const partsOf = (size: number, maxSteps: number) => {
      const meter = new SchemaPartsMeter(100_000, () => 'too many parts');
      const schema = { type: 'object', properties: properties(size), $defs: { any } };
      const { tooLargeUnions } = countSchemaCheck(schema, meter, false, maxSteps);
      return { tooLargeUnions, parts: meter.countedParts };
    };
    const [few, many, unread] = [partsOf(10, 20_000), partsOf(100, 20_000), partsOf(100, 800_000)];

    expect(many.tooLargeUnions).toEqual(['/$defs/any']);
    expect(unread.tooLargeUnions).toEqual([]);
    expect(many.parts - unread.parts).toBe(1_101);
    expect(many.parts - few.parts).toBeLessThan(500);
  });

  it('resolves every reference when it compiles a schema, and none for a value', () => {
    const next = { $ref: '#', description: 'The next one' };
    const properties = { next, all: { type: 'array', items: { anyOf: [{ type: 'null' }, next] } } };
    const { schema } = compileSchemaCheck({ type: 'object', properties, additionalProperties: { $ref: '#' } });
    const has = jest.spyOn(Map.prototype, 'has');
    const checked = checkValue(schema, { next: { next: {} }, all: [null, {}], other: {} });
    const asked = has.mock.calls.filter(([key]) => String(key).startsWith('#'));
    has.mockRestore();

    expect(checked.ok).toBe(true);
    expect(asked).toEqual([]);
  });

  it('takes objects of 300 properties 39 times in each other, and refuses a fortieth for the levels', () => {
    const names = Object.fromEntries(Array.from({ length: 299 }, (_, index) => [`name${index}`, { type: 'string' }]));
    const { schema } = compileSchemaCheck({ type: 'object', properties: { ...names, next: { $ref: '#' } } });
    const objects = (count: number) => Array.from({ length: count - 1 }).reduce<object>((next) => ({ next }), {});

    expect(checkValue(schema, objects(39)).ok).toBe(true);
    expect(checkValue(schema, objects(40))).toEqual({
      ok: false,
      problems: [{ path: [], message: 'the value has too many levels' }],
    });
  });

  it('takes a value of 450 levels, and refuses one of 3,000 for its levels', () => {
    const node = { type: 'object', properties: { next: { $ref: '#' }, id: { type: 'integer' } }, required: ['id'] };
    const { schema } = compileSchemaCheck(node);
    const levels = (count: number) => {
      let value: Record<string, unknown> = { id: 0 };
      for (let id = 1; id < count; id++) value = { id, next: value };
      return value;
    };
    expect(checkValue(schema, levels(450)).ok).toBe(true);
    expect(checkValue(schema, levels(3_000))).toEqual({
      ok: false,
      problems: [{ path: [], message: 'the value has too many levels' }],
    });
  });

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
  ])('names the place and the reason of the first problem, in a schema %s', (_case, type) => {
    const lineSchema = {
      ...type,
      properties: { sku: { type: 'string', maxLength: 2 }, count: { ...type, required: ['of'] } },
    };
    const { schema } = compileSchemaCheck({ ...type, properties: { line: lineSchema } });

    expect(checkValue(schema, { line: { sku: 1, count: {} } })).toEqual({
      ok: false,
      problems: [{ path: ['line', 'sku'], message: 'Invalid input: expected string, received number' }],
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
