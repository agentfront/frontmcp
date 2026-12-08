import { z } from '@frontmcp/lazy-zod';

import { createMockOwner, createMockProviderRegistry } from '../../__test-utils__/mocks';
import { ToolContext, ToolKind, type OutputPolicy, type ToolMetadata, type ToolRecord } from '../../common';
import { InvalidOutputError } from '../../errors';
import { ToolInstance } from '../tool.instance';
import { asElicitationFallback } from '../tool.utils';

class AnswerTool extends ToolContext {
  async execute() {
    return {};
  }
}

function toolWithOutput(outputSchema: unknown, serverOutput?: OutputPolicy): { tool: ToolInstance } {
  const record = {
    kind: ToolKind.CLASS_TOKEN,
    provide: AnswerTool,
    metadata: { name: 'answer', inputSchema: {}, outputSchema } as unknown as ToolMetadata,
  } as unknown as ToolRecord;
  const providers = createMockProviderRegistry();
  if (serverOutput)
    (providers.getActiveScope() as { metadata: { output?: OutputPolicy } }).metadata.output = serverOutput;
  return { tool: new ToolInstance(record, providers, createMockOwner()) };
}

const documentHit = z.object({ kind: z.literal('document'), title: z.string() });
const personHit = z.object({ kind: z.literal('person'), name: z.string() });

describe('ToolInstance output JSON Schema', () => {
  it('lists a union of object schemas as an object schema with anyOf', () => {
    const { tool } = toolWithOutput(z.union([documentHit, personHit]));

    expect(tool.getOutputJsonSchema()).toMatchObject({
      type: 'object',
      anyOf: [
        { type: 'object', required: ['kind', 'title'] },
        { type: 'object', required: ['kind', 'name'] },
      ],
    });
    expect(tool.getUnlistedOutputSchemaReason()).toBeUndefined();
  });

  it('lists a discriminated union as an object schema with oneOf', () => {
    const { tool } = toolWithOutput(z.discriminatedUnion('kind', [documentHit, personHit]));

    expect(tool.getOutputJsonSchema()).toMatchObject({
      type: 'object',
      oneOf: [{ type: 'object' }, { type: 'object' }],
    });
  });

  it('lists a union whose members are unions of object schemas', () => {
    const nested = z.union([z.union([documentHit, personHit]), z.object({ kind: z.literal('team') })]);

    expect(toolWithOutput(nested).tool.getOutputJsonSchema()).toMatchObject({ type: 'object' });
  });

  it('lists a union whose members are object schemas registered with an id', () => {
    const registeredUnion = z.union([
      documentHit.meta({ id: 'ToolInstanceSpecDocument' }),
      personHit.meta({ id: 'ToolInstanceSpecPerson' }),
    ]);
    const { tool } = toolWithOutput(registeredUnion);

    expect(tool.getOutputJsonSchema()).toMatchObject({
      type: 'object',
      anyOf: [{ $ref: '#/$defs/ToolInstanceSpecDocument' }, { $ref: '#/$defs/ToolInstanceSpecPerson' }],
      $defs: { ToolInstanceSpecDocument: { type: 'object' }, ToolInstanceSpecPerson: { type: 'object' } },
    });
    expect(tool.getUnlistedOutputSchemaReason()).toBeUndefined();
  });

  it('lists an object schema registered with an id', () => {
    const { tool } = toolWithOutput(documentHit.meta({ id: 'ToolInstanceSpecHit' }));

    expect(tool.getOutputJsonSchema()).toMatchObject({ type: 'object', $ref: '#/$defs/ToolInstanceSpecHit' });
  });

  it('leaves out a union of a registered object schema and a non-object member', () => {
    const { tool } = toolWithOutput(z.union([documentHit.meta({ id: 'ToolInstanceSpecMixed' }), z.string()]));

    expect(tool.getOutputJsonSchema()).toBeNull();
    expect(tool.getUnlistedOutputSchemaReason()).toContain('not an object schema or a union of object schemas');
  });

  it('leaves out a recursive union instead of following its references forever', () => {
    const recursiveUnion: z.ZodType = z.union([z.object({ leaf: z.string() }), z.lazy(() => recursiveUnion)]);
    const outerUnion = z.union([z.object({ root: z.string() }), recursiveUnion]);

    expect(toolWithOutput(recursiveUnion).tool.getOutputJsonSchema()).toBeNull();
    expect(toolWithOutput(outerUnion).tool.getOutputJsonSchema()).toBeNull();
    expect(toolWithOutput(outerUnion).tool.getUnlistedOutputSchemaReason()).toContain('not an object schema');
  });

  it.each([
    ['a union with a non-object member', z.union([documentHit, z.string()])],
    ['a nullable object', documentHit.nullable()],
    ['an array of objects', z.array(documentHit)],
  ])('leaves out %s and says why', (_label, outputSchema) => {
    const { tool } = toolWithOutput(outputSchema);

    expect(tool.getOutputJsonSchema()).toBeNull();
    expect(tool.getUnlistedOutputSchemaReason()).toBe('it is not an object schema or a union of object schemas');
  });

  it('says why when the output schema cannot be converted to JSON Schema', () => {
    const { tool } = toolWithOutput(z.object({ at: z.date() }));

    expect(tool.getOutputJsonSchema()).toBeNull();
    expect(tool.getUnlistedOutputSchemaReason()).toContain('Date cannot be represented in JSON Schema');
  });

  it('lists a primitive literal as the structuredContent it answers with', () => {
    const { tool } = toolWithOutput('number');

    expect(tool.getOutputJsonSchema()).toEqual({
      type: 'object',
      properties: { content: { type: 'number' } },
      required: ['content'],
      additionalProperties: false,
    });
    expect(tool.getUnlistedOutputSchemaReason()).toBeUndefined();
  });

  it.each([
    ['a Zod primitive', z.string()],
    ['a Zod date', z.date()],
    ['a media literal', 'image'],
    ['a multi-content array', ['string', 'image']],
    ['an empty raw shape', {}],
    ['no output schema', undefined],
  ])('lists nothing for %s, by design and with no reason to report', (_label, outputSchema) => {
    const { tool } = toolWithOutput(outputSchema);

    expect(tool.getOutputJsonSchema()).toBeNull();
    expect(tool.getUnlistedOutputSchemaReason()).toBeUndefined();
  });
});

describe('ToolInstance.parseOutput and undeclared keys', () => {
  const invoiceShape = { id: z.string(), lines: z.array(z.object({ sku: z.string() })) };
  const answer = {
    id: 'INV-1',
    costCenter: 'CC-7',
    lines: [
      { sku: 'A', margin: 0.4 },
      { sku: 'B', margin: 0.1 },
    ],
  };

  it("strips undeclared keys by default and under 'strip'", () => {
    const { tool } = toolWithOutput(invoiceShape);
    const declared = { id: 'INV-1', lines: [{ sku: 'A' }, { sku: 'B' }] };

    expect(tool.parseOutput(answer).structuredContent).toEqual(declared);
    expect(tool.parseOutput(answer, { undeclaredKeys: 'strip' }).structuredContent).toEqual(declared);
  });

  it("strips under 'warn' and reports each undeclared key path once", () => {
    const { tool } = toolWithOutput(invoiceShape);
    const onUndeclaredKeys = jest.fn();

    const result = tool.parseOutput(answer, { undeclaredKeys: 'warn', onUndeclaredKeys });

    expect(result.structuredContent).toEqual({ id: 'INV-1', lines: [{ sku: 'A' }, { sku: 'B' }] });
    expect(onUndeclaredKeys).toHaveBeenCalledWith(['costCenter', 'lines[].margin']);
  });

  it("does not report under 'warn' when the answer has no undeclared key", () => {
    const { tool } = toolWithOutput(invoiceShape);
    const onUndeclaredKeys = jest.fn();

    tool.parseOutput({ id: 'INV-2', lines: [] }, { undeclaredKeys: 'warn', onUndeclaredKeys });

    expect(onUndeclaredKeys).not.toHaveBeenCalled();
  });

  it("passes undeclared keys through to structuredContent and the text under 'keep'", () => {
    const { tool } = toolWithOutput(invoiceShape);

    const result = tool.parseOutput(answer, { undeclaredKeys: 'keep' });

    expect(result.structuredContent).toEqual(answer);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(answer);
  });

  it("refuses the answer under 'fail' with InvalidOutputError naming the keys", () => {
    const { tool } = toolWithOutput(invoiceShape);

    const parsed = tool.safeParseOutput(answer, { undeclaredKeys: 'fail' });

    expect(parsed.success).toBe(false);
    const error = (parsed as { error: Error }).error;
    expect(error).toBeInstanceOf(InvalidOutputError);
    expect(error.message).toContain('costCenter, lines[].margin');
  });

  it("accepts an answer with declared keys only under 'fail'", () => {
    const { tool } = toolWithOutput(invoiceShape);

    expect(tool.safeParseOutput({ id: 'INV-2', lines: [{ sku: 'A' }] }, { undeclaredKeys: 'fail' })).toMatchObject({
      success: true,
    });
  });

  it('applies the policy to a union output schema', () => {
    const { tool } = toolWithOutput(z.union([documentHit, personHit]));
    const hit = { kind: 'person', name: 'Ada', email: 'ada@example.com' };

    expect(tool.parseOutput(hit).structuredContent).toEqual({ kind: 'person', name: 'Ada' });
    expect(tool.parseOutput(hit, { undeclaredKeys: 'keep' }).structuredContent).toEqual(hit);
  });

  it('keeps an undeclared key next to a non-finite number left for the finalize stage', () => {
    const { tool } = toolWithOutput({ ratio: z.number() });

    expect(tool.parseOutput({ ratio: Infinity, note: 'n/a' }, { undeclaredKeys: 'keep' }).structuredContent).toEqual({
      ratio: Infinity,
      note: 'n/a',
    });
  });

  describe('with an object schema that sets its own unknown-key handling, which wins over the policy', () => {
    const policies = ['strip', 'warn', 'keep', 'fail'] as const;

    it.each(policies)("lets z.strictObject() refuse an undeclared key under '%s'", (undeclaredKeys) => {
      const { tool } = toolWithOutput(z.strictObject({ id: z.string() }));

      const parsed = tool.safeParseOutput({ id: '1', extra: true }, { undeclaredKeys });

      expect(parsed.success).toBe(false);
      expect((parsed as { error: Error }).error).toBeInstanceOf(InvalidOutputError);
    });

    it.each(policies)("lets z.looseObject() keep an undeclared key under '%s'", (undeclaredKeys) => {
      const { tool } = toolWithOutput(z.looseObject({ id: z.string() }));

      expect(tool.parseOutput({ id: '1', extra: true }, { undeclaredKeys }).structuredContent).toEqual({
        id: '1',
        extra: true,
      });
    });
  });

  it("refuses under 'keep' an undeclared key whose object the schema coerced to a primitive", () => {
    const { tool } = toolWithOutput({ payload: z.coerce.string() });

    const parsed = tool.safeParseOutput({ payload: { secret: 'x' } }, { undeclaredKeys: 'keep' });

    expect(parsed.success).toBe(false);
    const error = (parsed as { error: Error }).error;
    expect(error).toBeInstanceOf(InvalidOutputError);
    expect(error.message).toContain('payload.secret');
  });

  describe('with a cycle under a z.any() field, which the parse keeps by reference', () => {
    function cyclicAnswer() {
      const meta: Record<string, unknown> = { name: 'node' };
      meta['self'] = meta;
      return { id: '1', note: 'n/a', meta };
    }

    it("reports the undeclared key under 'warn' without following the cycle", () => {
      const { tool } = toolWithOutput({ id: z.string(), meta: z.any() });
      const onUndeclaredKeys = jest.fn();

      tool.parseOutput(cyclicAnswer(), { undeclaredKeys: 'warn', onUndeclaredKeys });

      expect(onUndeclaredKeys).toHaveBeenCalledWith(['note']);
    });

    it("keeps the undeclared key under 'keep' without following the cycle", () => {
      const { tool } = toolWithOutput({ id: z.string(), meta: z.any() });

      expect(tool.parseOutput(cyclicAnswer(), { undeclaredKeys: 'keep' }).structuredContent).toEqual({
        id: '1',
        note: 'n/a',
        meta: { name: 'node' },
      });
    });
  });

  describe('with a transform, whose output cannot be compared with the answer key by key', () => {
    const renamingSchema = z.object({ a: z.string() }).transform((value) => ({ renamed: value.a }));
    const droppingSchema = z
      .object({ id: z.string(), internal: z.string() })
      .transform(({ internal: _internal, ...rest }) => rest);

    it.each(['warn', 'keep', 'fail'] as const)(
      "returns the transformed output and strips an undeclared key under '%s'",
      (undeclaredKeys) => {
        const { tool } = toolWithOutput(renamingSchema);
        const onUndeclaredKeys = jest.fn();

        const result = tool.parseOutput({ a: 'x', extra: 1 }, { undeclaredKeys, onUndeclaredKeys });

        expect(result.structuredContent).toEqual({ renamed: 'x' });
        expect(onUndeclaredKeys).not.toHaveBeenCalled();
      },
    );

    it("never puts back a key the transform dropped under 'keep'", () => {
      const { tool } = toolWithOutput(droppingSchema);

      const result = tool.parseOutput({ id: '1', internal: 'secret' }, { undeclaredKeys: 'keep' });

      expect(result.structuredContent).toEqual({ id: '1' });
    });
  });
});

describe('ToolInstance.parseOutput of a CallToolResult the tool returns', () => {
  const quote = { price: 10, costCenter: 'CC-7' };
  const quoteResult = { content: [{ type: 'text', text: JSON.stringify(quote) }], structuredContent: quote };

  it('parses its structuredContent against an object outputSchema and rebuilds the text that repeats it', () => {
    const { tool } = toolWithOutput(z.object({ price: z.number() }));
    const onUndeclaredKeys = jest.fn();

    const result = tool.parseOutput(quoteResult, { undeclaredKeys: 'warn', onUndeclaredKeys });

    expect(result).toEqual({ content: [{ type: 'text', text: '{"price":10}' }], structuredContent: { price: 10 } });
    expect(onUndeclaredKeys).toHaveBeenCalledWith(['costCenter']);
  });

  it('leaves a result whose structuredContent has no undeclared key as it is', () => {
    const { tool } = toolWithOutput({ price: z.number() });
    const declaredResult = { content: [{ type: 'text', text: 'Ten' }], structuredContent: { price: 10 } };

    expect(tool.parseOutput(declaredResult)).toBe(declaredResult);
  });

  it('refuses a structuredContent that does not match the outputSchema when the caller passes no policy', () => {
    const { tool } = toolWithOutput({ price: z.string() });

    expect(() => tool.parseOutput(quoteResult)).toThrow(InvalidOutputError);
    expect(tool.safeParseOutput(quoteResult).success).toBe(false);
  });

  it("sends such a structuredContent as returned, and says so, under 'warn'", () => {
    const { tool } = toolWithOutput({ price: z.string() });
    const onInvalidStructuredContent = jest.fn();

    expect(tool.parseOutput(quoteResult, { validateStructuredContent: 'warn', onInvalidStructuredContent })).toBe(
      quoteResult,
    );
    expect(onInvalidStructuredContent).toHaveBeenCalledTimes(1);
  });

  describe('a validator that throws', () => {
    const throwingPrice = () =>
      toolWithOutput({
        price: z.number().refine(() => {
          throw new Error('rate service down');
        }),
      }).tool;

    it("sends the result as returned, and says so, under 'warn'", async () => {
      const onInvalidStructuredContent = jest.fn();
      const options = { validateStructuredContent: 'warn' as const, onInvalidStructuredContent };

      expect(throwingPrice().parseOutput(quoteResult, options)).toBe(quoteResult);
      await expect(throwingPrice().safeParseOutputAsync(quoteResult, options)).resolves.toEqual({
        success: true,
        data: quoteResult,
      });
      expect(onInvalidStructuredContent).toHaveBeenCalledTimes(2);
    });

    it("fails with InvalidOutputError under 'enforce'", async () => {
      expect(() => throwingPrice().parseOutput(quoteResult, { validateStructuredContent: 'enforce' })).toThrow(
        InvalidOutputError,
      );
      const parsed = await throwingPrice().safeParseOutputAsync(quoteResult, { validateStructuredContent: 'enforce' });
      expect(parsed.success).toBe(false);
      expect((parsed as { error: unknown }).error).toBeInstanceOf(InvalidOutputError);
    });
  });

  it("uses the server's 'warn' for a caller that passes no policy, as tools/call does", () => {
    const { tool } = toolWithOutput({ price: z.string() }, { validateStructuredContent: 'warn' });

    expect(tool.parseOutput(quoteResult)).toBe(quoteResult);
  });

  it('treats a successful result without structuredContent as one that misses an object outputSchema', () => {
    const { tool } = toolWithOutput({ price: z.number() });
    const contentOnly = { content: [{ type: 'text', text: 'Ten' }] };
    const onInvalidStructuredContent = jest.fn();

    expect(tool.parseOutput(contentOnly, { validateStructuredContent: 'warn', onInvalidStructuredContent })).toBe(
      contentOnly,
    );
    expect(onInvalidStructuredContent).toHaveBeenCalledTimes(1);
    expect(() => tool.parseOutput(contentOnly)).toThrow(InvalidOutputError);
  });

  it("sends the SDK's elicitation fallback answer as returned, under 'enforce' too", () => {
    const { tool } = toolWithOutput({ price: z.number() });
    const fallback = asElicitationFallback({
      content: [{ type: 'text', text: 'Answer first' }],
      _meta: { elicitationPending: { elicitId: 'e-1' } },
    });
    const onInvalidStructuredContent = jest.fn();

    expect(tool.parseOutput(fallback, { validateStructuredContent: 'enforce', onInvalidStructuredContent })).toBe(
      fallback,
    );
    expect(onInvalidStructuredContent).not.toHaveBeenCalled();
  });

  it("validates a tool's own answer that only names an elicitation in its _meta", () => {
    const { tool } = toolWithOutput({ price: z.number() });
    const claimed = {
      content: [{ type: 'text', text: 'Answer first' }],
      _meta: { elicitationPending: { elicitId: 'e-1' } },
    };

    expect(() => tool.parseOutput(claimed, { validateStructuredContent: 'enforce' })).toThrow(InvalidOutputError);
  });

  it("fails with INVALID_OUTPUT when its structuredContent does not match the outputSchema under 'enforce'", () => {
    const { tool } = toolWithOutput({ price: z.string() });

    expect(() => tool.parseOutput(quoteResult, { validateStructuredContent: 'enforce' })).toThrow(InvalidOutputError);
  });

  it('rewrites a text block that repeats structuredContent as other JSON, keeping its other fields', () => {
    const { tool } = toolWithOutput({ price: z.number() });
    const spacedEcho = {
      type: 'text',
      text: '{\n  "costCenter": "CC-7",\n  "price": 10\n}',
      annotations: { priority: 1 },
    };

    const result = tool.parseOutput({ content: [spacedEcho], structuredContent: quote });

    expect(result.content).toEqual([{ type: 'text', text: '{"price":10}', annotations: { priority: 1 } }]);
  });

  it.each([
    ['an array outputSchema', z.array(z.string()), { content: [], structuredContent: { value: ['a', 'b'] } }],
    ['an error result', { price: z.number() }, { ...quoteResult, isError: true }],
    ["a remote tool's result (outputSchema 'json')", 'json', quoteResult],
    ['a scalar outputSchema', z.string(), quoteResult],
    ['no outputSchema', undefined, quoteResult],
  ])('sends %s as returned', (_label, outputSchema, result) => {
    const { tool } = toolWithOutput(outputSchema);

    expect(tool.parseOutput(result)).toBe(result);
  });
});
