/**
 * #1841: resource templates whose parameters are declared with Zod, Valibot, ArkType, TypeBox or a plain JSON Schema
 * validate the values taken from the URI with their own library, and refuse invalid ones with the same INVALID_INPUT.
 */
import { expect, test } from '@frontmcp/testing';

const libraries = ['zod', 'valibot', 'arktype', 'typebox', 'json-schema'];

test.describe('Standard Schema and JSON Schema resource template parameters', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standard-schema/src/main.ts',
    project: 'demo-e2e-standard-schema',
    publicMode: true,
  });

  for (const library of libraries) {
    test(`a ${library} template gives execute() the validated parameters`, async ({ mcp }) => {
      const result = await mcp.resources.read(`forecast://${library}/Paris/today`);

      expect(result.isSuccess).toBe(true);
      expect(result.json()).toEqual({ city: 'Paris', day: 'today' });
    });

    test(`a ${library} template refuses invalid parameters with INVALID_INPUT`, async ({ mcp }) => {
      const result = await mcp.resources.read(`forecast://${library}/P/someday`);

      expect(result.isError).toBe(true);
      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toContain('Invalid resource template parameters');
    });
  }

  test('gives execute() the value a coercing schema gives', async ({ mcp }) => {
    const result = await mcp.resources.read('forecast://week/Paris/12');

    expect(result.json()).toEqual({ city: 'Paris', week: 12, next: 13 });
  });
});
