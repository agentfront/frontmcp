import { getCompiledOpSchemas, uncheckedInputsOf } from '../executor/schema-cache';

describe('schema-cache', () => {
  it('compiles an operation once, and returns the same schemas for it after', () => {
    const operation = {
      inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
      outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    };

    expect(getCompiledOpSchemas(operation)).toBe(getCompiledOpSchemas(operation));
  });

  it('compiles a changed operation afresh, even with the same bundle version and operation id', () => {
    const before = { inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, outputSchema: {} };
    const after = { inputSchema: { type: 'object', properties: { id: { type: 'number' } } }, outputSchema: {} };

    expect(getCompiledOpSchemas(before).input.safeParse({ id: 'INV-1' }).success).toBe(true);
    expect(getCompiledOpSchemas(after).input.safeParse({ id: 'INV-1' }).success).toBe(false);
    expect(getCompiledOpSchemas(before).input.safeParse({ id: 'INV-1' }).success).toBe(true);
  });

  it('checks an input against the rest of its schema where a keyword is not checked', () => {
    const inputSchema = {
      type: 'object',
      properties: { id: { type: 'string', pattern: '^\\p{L}+$' } },
      required: ['id'],
      dependentRequired: { id: ['to'] },
    };
    const { inputFor, inputConversionFailed } = getCompiledOpSchemas({ inputSchema, outputSchema: {} });
    const isTaken = (value: object) => inputFor(value).safeParse(value).success;

    expect(inputConversionFailed).toBe(false);
    expect(uncheckedInputsOf({ inputSchema, outputSchema: {} })).toEqual({
      all: false,
      places: ['/dependentRequired'],
    });
    expect([isTaken({ id: 'Zoë' }), isTaken({ id: '1' }), isTaken({ id: 1 }), isTaken({})]).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('checks a text with the pattern of its schema, in an input and in an answer', () => {
    const schema = { type: 'object', properties: { name: { type: 'string', pattern: '^[a-z]+ [a-z]+$' } } };
    const { inputFor, outputFor } = getCompiledOpSchemas({ inputSchema: schema, outputSchema: schema });

    for (const schemaFor of [inputFor, outputFor]) {
      const [matching, other] = [{ name: 'first note' }, { name: 'note 1' }];
      expect(schemaFor(matching).safeParse(matching).success).toBe(true);
      expect(schemaFor(other).safeParse(other).success).toBe(false);
    }
  });

  it('checks the rest of an answer where a definition with a pattern stands in a oneOf too', () => {
    const word = { $ref: '#/$defs/word' };
    const outputSchema = {
      $defs: { word: { type: 'string', pattern: '[a-z]+@' } },
      type: 'object',
      properties: { word, other: { oneOf: [word, { type: 'integer' }] }, size: { type: 'integer' } },
    };
    const { outputFor } = getCompiledOpSchemas({ inputSchema: {}, outputSchema });
    const isTaken = (answer: Record<string, unknown>) => outputFor(answer).safeParse(answer).success;
    const text = 'a'.repeat(40_000);

    expect(isTaken({ word: text, other: text, size: 1 })).toBe(true);
    expect(isTaken({ word: text, size: 'big' })).toBe(false);
    expect(isTaken({ word: text, other: true })).toBe(false);
    expect(isTaken({ word: 'a', size: 1 })).toBe(false);
  });

  it('keeps what no pattern with a limit decides in the check of such an answer', () => {
    const word = { type: 'string', pattern: '[a-z]+@' };
    const strings = { type: 'array', contains: { oneOf: [word, { type: 'null' }] }, maxContains: 1 };
    const outputSchema = {
      type: 'object',
      properties: {
        slow: { oneOf: [word, { type: 'integer' }] },
        count: { oneOf: [{ type: 'number' }, { type: 'integer' }] },
        values: { type: 'array', contains: { type: 'integer' }, maxContains: 1 },
        strings,
        labels: { type: 'object', patternProperties: { '[a-z]+@': {}, '^x-': { type: 'integer' } } },
      },
    };
    const { outputFor } = getCompiledOpSchemas({ inputSchema: {}, outputSchema });
    const slow = 'a'.repeat(40_000);
    const isTaken = (answer: Record<string, unknown>) =>
      outputFor({ slow, ...answer }).safeParse({ slow, ...answer }).success;

    expect(isTaken({ count: 1.5, values: [1, 'a'], strings: ['a@', 'a'], labels: { 'x-a': 1 } })).toBe(true);
    expect(isTaken({ count: 1 })).toBe(false);
    expect(isTaken({ values: [1, 2] })).toBe(false);
    expect(isTaken({ labels: { 'x-a': 'one' } })).toBe(false);
  });

  describe('a pattern with a limit that decides more than its own text', () => {
    const word = { type: 'string', pattern: '[a-z]+@' };
    const schemaOf = ($defs: Record<string, unknown>, properties: Record<string, unknown>) => ({
      type: 'object',
      additionalProperties: false,
      required: ['size'],
      $defs,
      properties: { size: { type: 'integer' }, scope: { type: 'string', default: 'team' }, ...properties },
    });
    const parse = (inputSchema: Record<string, unknown>, input: Record<string, unknown>) =>
      getCompiledOpSchemas({ inputSchema, outputSchema: {} }).inputFor(input).safeParse(input);

    it.each([
      ['word', '#/$defs/word'],
      ['a/b', '#/$defs/a~1b'],
    ])('checks an input where the definition is %s', (name, $ref) => {
      const schema = schemaOf({ [name]: word }, { one: { oneOf: [{ $ref }, { type: 'integer' }] } });

      expect(parse(schema, { size: 1, one: 'a@' }).data).toEqual({ size: 1, one: 'a@', scope: 'team' });
      for (const input of [{ size: 'big' }, {}, { size: 1, other: 1 }, { size: 1, one: 'a' }, { size: 1, one: true }]) {
        expect(parse(schema, input).success).toBe(false);
      }
      expect(parse(schema, { size: 1, one: 'a'.repeat(12_000) }).error?.issues[0].message).toBe(
        'a text reaches the step limit of the patterns',
      );
    });

    it('refuses an input, and says why, where the texts of the schema are not counted', () => {
      const one = { oneOf: [word, { type: 'integer' }] };
      const schema = schemaOf({}, { one, code: { type: 'string', pattern: ['a+b'] } });

      expect(parse(schema, { size: 1 }).error?.issues[0].message).toContain(
        'they are not counted where that has pattern at /properties/code',
      );
    });
  });

  it('rejects missing required fields on the input schema', () => {
    const { input } = getCompiledOpSchemas({
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, amount: { type: 'number' } },
        required: ['id', 'amount'],
      },
      outputSchema: {},
    });

    expect(input.safeParse({ id: 'x' }).success).toBe(false);
  });

  it('accepts well-formed inputs', () => {
    const { input } = getCompiledOpSchemas({
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: {},
    });

    expect(input.safeParse({ id: 'x' }).success).toBe(true);
  });

  it('falls back to a permissive schema when JSON Schema is missing or malformed', () => {
    const { input, inputConversionFailed } = getCompiledOpSchemas({
      inputSchema: undefined as unknown as Record<string, unknown>,
      outputSchema: {},
    });

    expect(inputConversionFailed).toBe(true);
    expect(input.safeParse({ a: 1 }).success).toBe(true);
  });

  describe('a $ref of the input schema that leads outside it', () => {
    const elsewhere = { $ref: './crm.json#/Customer' };
    const text = { type: 'string' };
    const amount = { type: 'number' };
    const operationWith = (customer: unknown) => ({
      inputSchema: { type: 'object', properties: { customer, amount }, required: ['amount'] },
      outputSchema: {},
    });

    it.each<[string, unknown, unknown, string]>([
      ['as an input', elsewhere, { vip: true }, '/$ref'],
      ['in a list', { type: 'array', items: elsewhere }, [1, 'a'], '/items/$ref'],
      ['in a oneOf', { oneOf: [text, elsewhere] }, 'a', '/oneOf/1/$ref'],
    ])('takes any value %s', (_case, customer, value, place) => {
      const operation = operationWith(customer);
      expect(uncheckedInputsOf(operation)).toEqual({ all: false, places: [`/properties/customer${place}`] });

      const { input, inputConversionFailed } = getCompiledOpSchemas(operation);
      expect(inputConversionFailed).toBe(false);
      expect(input.safeParse({ customer: value, amount: 5 }).success).toBe(true);
    });

    it('leaves the rest of the input to be checked', () => {
      const operation = operationWith(elsewhere);

      expect(uncheckedInputsOf(operation).places).toHaveLength(1);
      expect(getCompiledOpSchemas(operation).input.safeParse({ customer: 1 }).success).toBe(false);
    });

    it('is not left out of an output schema', () => {
      const { outputConversionFailed } = getCompiledOpSchemas({ inputSchema: {}, outputSchema: elsewhere });

      expect(outputConversionFailed).toBe(true);
    });
  });

  it('reads a schema that is nested very deep without an error', () => {
    let inputSchema: Record<string, unknown> = { $ref: './crm.json' };
    for (let depth = 0; depth < 50_000; depth++) inputSchema = { items: inputSchema };

    const operation = { inputSchema, outputSchema: {} };
    expect(uncheckedInputsOf(operation)).toEqual({ all: true, places: [] });
    expect(getCompiledOpSchemas(operation).inputConversionFailed).toBe(true);
  });
});
