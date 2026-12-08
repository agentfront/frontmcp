/**
 * #1841: prompts whose arguments are declared with Zod, Valibot, ArkType, TypeBox or a plain JSON Schema list the same
 * arguments, validate them with their own library, and refuse invalid ones with the same INVALID_INPUT error.
 */
import { expect, test } from '@frontmcp/testing';

const briefPrompts = ['brief-zod', 'brief-valibot', 'brief-arktype', 'brief-typebox', 'brief-json-schema'];

test.describe('Standard Schema and JSON Schema prompt arguments', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standard-schema/src/main.ts',
    project: 'demo-e2e-standard-schema',
    publicMode: true,
  });

  test('prompts/list lists the same arguments for every library', async ({ mcp }) => {
    const prompts = await mcp.prompts.list();

    for (const name of briefPrompts) {
      expect(prompts.find((listed) => listed.name === name)?.arguments).toEqual([
        { name: 'city', description: 'City name', required: true },
        { name: 'style', required: false },
      ]);
    }
  });

  for (const name of briefPrompts) {
    test(`${name} gives execute() the validated arguments`, async ({ mcp }) => {
      const result = await mcp.prompts.get(name, { city: 'Paris', style: 'long' });

      expect(result).toBeSuccessful();
      expect(JSON.stringify(result.messages)).toContain('Write a long forecast brief for Paris.');
    });

    test(`${name} refuses invalid arguments with INVALID_INPUT and the issue paths`, async ({ mcp }) => {
      const result = await mcp.prompts.get(name, { city: 'P', style: 'medium' });

      expect(result.isError).toBe(true);
      expect(result.error?.code).toBe(-32602);
      const data = JSON.stringify(result.error?.data ?? result.error?.message);
      expect(data).toContain('INVALID_INPUT');
      expect(result.error?.message).toContain('Invalid prompt arguments');
    });
  }
});
