/**
 * #1627, #1841: tools declared with Zod, Valibot, ArkType, TypeBox or a plain JSON Schema list the same JSON Schema, validate their
 * arguments and output with their own library, and answer invalid arguments with the same INVALID_INPUT result.
 */
import { expect, test } from '@frontmcp/testing';

const forecastTools = [
  'forecast-zod',
  'forecast-valibot',
  'forecast-arktype',
  'forecast-typebox',
  'forecast-json-schema',
];

function withoutDialect(schema: unknown): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = (schema ?? {}) as Record<string, unknown>;
  return rest;
}

function issuesOf(text: string): Array<{ path: unknown[]; message: unknown }> {
  const details = text.slice(text.indexOf('Details: ') + 'Details: '.length);
  return (JSON.parse(details) as Array<{ path: unknown[]; message: unknown }>).map(({ path, message }) => ({
    path,
    message,
  }));
}

test.describe('Standard Schema and JSON Schema tools', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standard-schema/src/main.ts',
    project: 'demo-e2e-standard-schema',
    publicMode: true,
  });

  test('tools/list lists the same input and output JSON Schema for every library', async ({ mcp }) => {
    const tools = await mcp.tools.list();
    const listed = forecastTools.map((name) => tools.find((tool) => tool.name === name));
    const [zodTool, ...others] = listed;

    expect(withoutDialect(zodTool?.inputSchema)).toEqual({
      type: 'object',
      properties: { city: { type: 'string', minLength: 2 }, days: { type: 'number' } },
      required: ['city'],
    });
    for (const tool of others) {
      expect(withoutDialect(tool?.inputSchema)).toEqual(withoutDialect(zodTool?.inputSchema));
      expect(withoutDialect(tool?.outputSchema)).toMatchObject({
        type: 'object',
        properties: { city: { type: 'string' }, days: { type: 'number' } },
        required: ['city', 'days'],
      });
    }
  });

  test('lists inputJsonSchema for a schema that gives none', async ({ mcp }) => {
    const tools = await mcp.tools.list();
    expect(tools.find((tool) => tool.name === 'reserve-city')?.inputSchema).toEqual({
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    });
  });

  for (const name of forecastTools) {
    test(`${name} validates its arguments and answers with structuredContent`, async ({ mcp }) => {
      const result = await mcp.tools.call(name, { city: 'Paris', days: 3 });

      expect(result).toBeSuccessful();
      expect(result.raw.structuredContent).toEqual({ city: 'Paris', days: 3 });
    });

    test(`${name} answers invalid arguments with INVALID_INPUT and the issue paths`, async ({ mcp }) => {
      const result = await mcp.tools.call(name, { city: 'P', days: 'soon' });

      expect(result).toBeError('INVALID_INPUT');
      const text = (result.raw.content[0] as { text: string }).text;
      expect(text).toContain('Invalid tool input');
      const issues = issuesOf(text);
      expect(issues.map((issue) => issue.path)).toEqual(expect.arrayContaining([['city'], ['days']]));
      for (const issue of issues) expect(typeof issue.message).toBe('string');
    });
  }

  test('awaits a schema that validates asynchronously', async ({ mcp }) => {
    const accepted = await mcp.tools.call('reserve-city', { city: 'Paris' });
    expect(accepted).toBeSuccessful();

    const refused = await mcp.tools.call('reserve-city', { city: 'Atlantis' });
    expect(refused).toBeError('INVALID_INPUT');
    expect(issuesOf((refused.raw.content[0] as { text: string }).text)).toEqual([
      { path: ['city'], message: 'This city is already reserved' },
    ]);
  });

  test('awaits an output schema that transforms asynchronously', async ({ mcp }) => {
    const result = await mcp.tools.call('round-temp', {});

    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({ temp: 21 });
  });

  test("runs a call whose transform rewrote a declared field under undeclaredKeys 'fail'", async ({ mcp }) => {
    const result = await mcp.tools.call('search-text', { query: { text: 'rain' } });
    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({ searched: 'rain' });

    const refused = await mcp.tools.call('search-text', { query: { text: 'rain' }, limit: 5 });
    expect(refused).toBeError('INVALID_INPUT');
    const text = (refused.raw.content[0] as { text: string }).text;
    expect(text).toContain("'limit'");
    expect(text).not.toContain('query.text');
  });

  test('checks a returned structuredContent against outputJsonSchema for a schema that gives none', async ({ mcp }) => {
    expect(await mcp.tools.call('count-report', { count: 3 })).toBeSuccessful();
    expect(await mcp.tools.call('count-report', { count: 'bad' })).toBeError('INVALID_OUTPUT');
  });

  test('checks a returned structuredContent against a JSON Schema union of objects', async ({ mcp }) => {
    const listed = (await mcp.tools.list()).find((tool) => tool.name === 'either-shape');
    expect(listed?.outputSchema).toMatchObject({ type: 'object' });

    expect(await mcp.tools.call('either-shape', { shape: { y: 1 } })).toBeSuccessful();
    expect(await mcp.tools.call('either-shape', { shape: { x: 42 } })).toBeError('INVALID_OUTPUT');
  });
});
