import { getCompiledOpSchemas, slowPatternsOf, uncheckedKeywordsOf } from '../executor/schema-cache';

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
});
