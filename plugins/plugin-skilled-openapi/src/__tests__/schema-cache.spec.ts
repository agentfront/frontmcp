import {
  forgetCompiledSchemas,
  getCompiledOpSchemas,
  MAX_KEPT_PARTS,
  readOperationSchemas,
  slowPatternsOf,
  type OperationSchemas,
} from '../executor/schema-cache';

const uncheckedKeywordsOf = (operation: OperationSchemas) =>
  [...readOperationSchemas([{ operationId: 'getInvoice', ...operation }], 1_000).values()][0].unchecked;

/** An operation with so many inputs, which no other operation has. */
const withInputs = (inputs: number, name: string) => ({
  operationId: name,
  inputSchema: {
    type: 'object',
    properties: Object.fromEntries(
      Array.from({ length: inputs }, (_, index) => [`${name}${index}`, { type: 'string', maxLength: index + 1 }]),
    ),
  },
  outputSchema: {},
});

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

  it('names the keywords of both schemas that calls are not checked against', () => {
    const operation = {
      inputSchema: { type: 'object', properties: { id: { type: 'string', not: { const: 'x' } } } },
      outputSchema: { if: { required: ['a'] }, then: { required: ['b'] } },
    };

    expect(uncheckedKeywordsOf(operation)).toEqual(['inputSchema /properties/id/not', 'outputSchema /if']);
    expect(uncheckedKeywordsOf({ inputSchema: { type: 'object' }, outputSchema: {} })).toEqual([]);
    expect(getCompiledOpSchemas(operation)).toMatchObject({
      inputConversionFailed: false,
      outputConversionFailed: false,
    });
  });

  it('checks a pattern that can take a text in more than one way, and refuses a text that is too long for it', () => {
    const operation = {
      inputSchema: { type: 'object', properties: { name: { type: 'string', pattern: '^(a+)+$' } } },
      outputSchema: { patternProperties: { '^(b|b)*$': {} } },
    };
    const { input, checkAnswer } = getCompiledOpSchemas(operation);

    expect(uncheckedKeywordsOf(operation)).toEqual([]);
    expect(checkAnswer({ bbb: 1 })).toEqual({ ok: true, value: { bbb: 1 } });
    expect(checkAnswer({ [`${'b'.repeat(28)}!`]: 1 })).toMatchObject({ ok: true, unmatched: { path: [] } });
    expect(input.safeParse({ name: 'aaaa' }).success).toBe(true);
    expect(input.safeParse({ name: 'b' }).success).toBe(false);
    expect(input.safeParse({ name: `${'a'.repeat(23)}!` }).error?.issues).toEqual([
      expect.objectContaining({ path: ['name'], message: expect.stringMatching(/^a text of 24 characters /) }),
    ]);
    expect(slowPatternsOf(operation)).toEqual([
      { schema: 'inputSchema', place: '^(a+)+$ at inputSchema /properties/name' },
      { schema: 'outputSchema', place: '^(b|b)*$ at outputSchema /' },
    ]);
  });

  it('says why an operation cannot be called when a schema of it is not JSON', () => {
    const outputSchema: Record<string, unknown> = {};
    outputSchema['self'] = outputSchema;
    const operation = { inputSchema: {}, outputSchema };

    expect(getCompiledOpSchemas(operation).unreadable).toMatch(/circular/i);
    expect(uncheckedKeywordsOf(operation)).toEqual([]);
  });

  it('counts the schemas of all operations together, and names the operation that is one too many', () => {
    const operations = ['a', 'b', 'c'].map((name) => withInputs(100, name));

    expect(readOperationSchemas(operations, 3_000).size).toBe(3);
    expect(() => readOperationSchemas(operations, 1_000)).toThrow(
      'the schemas of its operations, read up to "b", have more than 1000 parts',
    );
  });

  it('counts what is written for at least half of its parts, where equal parts are kept once', () => {
    const line = { type: 'object', properties: { sku: { type: 'string' } } };
    const inputSchema = { anyOf: Array.from({ length: 1_000 }, () => line) };
    const operation = { operationId: 'getInvoice', inputSchema, outputSchema: {} };

    expect(readOperationSchemas([operation], 2_500).size).toBe(1);
    expect(() => readOperationSchemas([operation], 1_400)).toThrow('have more than 1400 parts');
  });

  it('compiles a schema that repeats as much as its bundle may have', () => {
    const names = Array.from({ length: 400 }, (_, index) => `b${index}`);
    const patterns = Object.fromEntries(names.map((name) => [`^a${name}`, {}]));
    const operation = {
      operationId: 'getInvoice',
      inputSchema: { type: 'object', patternProperties: patterns, required: names },
      outputSchema: {},
    };
    readOperationSchemas([operation], 250_000);

    expect(getCompiledOpSchemas(operation).unreadable).toBeUndefined();
    expect(getCompiledOpSchemas({ ...operation, inputSchema: { ...operation.inputSchema } }).unreadable).toContain(
      'repeats more than 100000 parts',
    );
  });

  it('refuses an operation whose checks by themselves are too large to keep', () => {
    expect(() => readOperationSchemas([withInputs(10_000, 'getInvoice')], 1_000_000)).toThrow(
      `and ${MAX_KEPT_PARTS} can be kept in memory`,
    );
  });

  it('refuses an operation with 150,000 schemas in one list', () => {
    const anyOf = Array.from({ length: 150_000 }, () => ({ type: 'string' }));
    const operation = { operationId: 'getInvoice', inputSchema: { anyOf }, outputSchema: {} };

    expect(() => readOperationSchemas([operation], 1_000_000)).toThrow(`and ${MAX_KEPT_PARTS} can be kept in memory`);
  }, 60_000);

  it('takes no value for a schema that could not be counted, and says why', () => {
    const toJSON = jest.fn(() => ({ type: 'object' }));
    toJSON.mockImplementationOnce(() => {
      throw new RangeError('not counted');
    });
    const operation = { operationId: 'getInvoice', inputSchema: { toJSON }, outputSchema: {} };
    readOperationSchemas([operation], 1_000);

    const { input, unreadable } = getCompiledOpSchemas(operation);

    expect(unreadable).toBe('not counted');
    expect(input.safeParse({}).success).toBe(false);
  });

  it.each(['a text', undefined])('names an operation unreadable when what is thrown is no error: %s', (thrown) => {
    const toJSON = () => {
      throw thrown;
    };
    const operation = { operationId: 'getInvoice', inputSchema: { type: 'object' }, outputSchema: { toJSON } };
    readOperationSchemas([operation], 1_000);

    expect(getCompiledOpSchemas(operation).unreadable).toBe(String(thrown));
  });

  it('keeps the checks that were used last, and compiles the others again', () => {
    const [first, second, ...others] = Array.from({ length: 8 }, (_, index) => withInputs(1_000, `o${index}x`));
    readOperationSchemas([first, second, ...others], 1_000_000);
    const [ofFirst, ofSecond] = [first, second].map(getCompiledOpSchemas);
    for (const operation of others) {
      getCompiledOpSchemas(operation);
      expect(getCompiledOpSchemas(first)).toBe(ofFirst);
    }

    const again = getCompiledOpSchemas(second);
    expect(again).not.toBe(ofSecond);
    expect(again.input.safeParse({ o1x0: 'a' }).success).toBe(true);
    expect(again.input.safeParse({ o1x0: 'ab' }).success).toBe(false);

    forgetCompiledSchemas(second);
    expect(getCompiledOpSchemas(second)).not.toBe(again);
  });
});
