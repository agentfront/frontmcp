/**
 * #1841: elicitation forms declared with Zod, Valibot, ArkType, TypeBox or a plain JSON Schema ask the client for the
 * same requestedSchema and check the answer with their own library.
 */
import { expect, test } from '@frontmcp/testing';

const libraries = ['zod', 'valibot', 'arktype', 'typebox', 'json-schema'];

function withoutDialect(schema: unknown): Record<string, unknown> {
  const { $schema: _dialect, additionalProperties: _closed, ...rest } = (schema ?? {}) as Record<string, unknown>;
  return rest;
}

test.describe('Standard Schema and JSON Schema elicitation forms', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standard-schema/src/main.elicitation.ts',
    project: 'demo-e2e-standard-schema',
    publicMode: true,
  });

  for (const library of libraries) {
    test(`a ${library} form asks for the same fields and gives the tool the checked answer`, async ({ mcp }) => {
      const asked: unknown[] = [];
      mcp.onElicitation(async (request) => {
        asked.push(request.requestedSchema);
        return { action: 'accept', content: { approved: true, note: 'go' } };
      });

      const result = await mcp.tools.call(`approve-trip-${library}`, {});

      expect(result).toBeSuccessful();
      expect(result.json()).toEqual({ status: 'accept', approved: true, note: 'go' });
      expect(withoutDialect(asked[0])).toEqual({
        type: 'object',
        properties: { approved: { type: 'boolean' }, note: { type: 'string', maxLength: 20 } },
        required: ['approved'],
      });
    });

    test(`a ${library} form refuses an answer its schema does not accept`, async ({ mcp }) => {
      mcp.onElicitation(async () => ({ action: 'accept', content: { approved: 'yes', note: 'x'.repeat(30) } }));

      const result = await mcp.tools.call(`approve-trip-${library}`, {});

      expect(result).toBeError('INVALID_INPUT');
      expect(JSON.stringify(result.raw.content)).toContain(
        'The elicitation answer does not match the requested schema',
      );
    });
  }
});
