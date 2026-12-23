import { getCompiledOpSchemas, uncheckedKeywordsOf } from '../executor/schema-cache';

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

  it('leaves out a pattern whose matching time can grow out of proportion to the value', () => {
    const operation = {
      inputSchema: { type: 'object', properties: { name: { type: 'string', pattern: '^(a+)+$', maxLength: 3 } } },
      outputSchema: {},
    };
    const { input } = getCompiledOpSchemas(operation);

    expect(uncheckedKeywordsOf(operation)).toEqual(['inputSchema /properties/name/pattern']);
    expect(input.safeParse({ name: 'b' }).success).toBe(true);
    expect(input.safeParse({ name: 'aaaa' }).success).toBe(false);
  });

  it('says why an operation cannot be called when a schema of it is not JSON', () => {
    const outputSchema: Record<string, unknown> = {};
    outputSchema['self'] = outputSchema;
    const operation = { inputSchema: {}, outputSchema };

    expect(getCompiledOpSchemas(operation).unreadable).toMatch(/circular/i);
    expect(uncheckedKeywordsOf(operation)).toEqual([]);
  });
});
