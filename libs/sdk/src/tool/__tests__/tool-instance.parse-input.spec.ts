import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { createMockOwner, createMockProviderRegistry } from '../../__test-utils__/mocks';
import { ToolContext, ToolKind, type ToolMetadata, type ToolRecord } from '../../common';
import { EntrySchemaError } from '../../errors';
import { resolveEntrySchema } from '../../schema/entry-schema';
import { ToolInstance } from '../tool.instance';

class AddTool extends ToolContext {
  async execute(input: { a: number; b: number }) {
    return input.a + input.b;
  }
}

function addTool(metadata: Partial<ToolMetadata> = {}): ToolInstance {
  const record = {
    kind: ToolKind.CLASS_TOKEN,
    provide: AddTool,
    metadata: { name: 'add', inputSchema: { a: z.number(), b: z.number() }, ...metadata },
  } as unknown as ToolRecord;
  return new ToolInstance(record, createMockProviderRegistry(), createMockOwner());
}

const addJsonSchema = {
  type: 'object',
  properties: { a: { type: 'number' }, b: { type: 'number' } },
  required: ['a', 'b'],
};

async function issuesOf(tool: ToolInstance, args: Record<string, unknown>): Promise<unknown> {
  const error = await tool.parseInput({ name: 'add', arguments: args }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(z.ZodError);
  return (error as z.ZodError).issues.map(({ path, message }) => ({ path, message }));
}

describe('ToolInstance.parseInput', () => {
  it('validates the arguments and strips unknown keys on every call', async () => {
    const tool = addTool();
    await expect(tool.parseInput({ name: 'add', arguments: { a: 2, b: 3, extra: true } })).resolves.toEqual({
      a: 2,
      b: 3,
    });
    await expect(tool.parseInput({ name: 'add', arguments: { a: 1.5, b: -4 } })).resolves.toEqual({ a: 1.5, b: -4 });
    await expect(tool.parseInput({ name: 'add', arguments: { a: '2', b: 3 } })).rejects.toThrow(z.ZodError);
    await expect(tool.parseInput({ name: 'add', arguments: { a: 2 } })).rejects.toThrow(z.ZodError);
  });

  it('reports the same issues as z.object(inputSchema)', async () => {
    const tool = addTool();
    const args = { a: '2' };
    const expected = z.object({ a: z.number(), b: z.number() }).safeParse(args);
    const error = await tool.parseInput({ name: 'add', arguments: args }).catch((caught: unknown) => caught);
    expect((error as z.ZodError).issues).toEqual(expected.error?.issues);
  });

  it('builds the object schema once for a shape and follows a replaced inputSchema', async () => {
    const tool = addTool();
    const first = resolveEntrySchema(tool.inputSchema).zod;
    await tool.parseInput({ name: 'add', arguments: { a: 1, b: 1 } });
    expect(resolveEntrySchema(tool.inputSchema).zod).toBe(first);
    tool.inputSchema = { a: z.number(), b: z.number(), c: z.string() };
    await expect(tool.parseInput({ name: 'add', arguments: { a: 2, b: 3 } })).rejects.toThrow(z.ZodError);
    await expect(tool.parseInput({ name: 'add', arguments: { a: 2, b: 3, c: 'x' } })).resolves.toEqual({
      a: 2,
      b: 3,
      c: 'x',
    });
  });

  it('passes a raw JSON Schema tool its arguments through unchanged', async () => {
    const tool = addTool({ rawInputSchema: { type: 'object' } } as Partial<ToolMetadata>);
    await expect(tool.parseInput({ name: 'add', arguments: { a: '2', extra: true } })).resolves.toEqual({
      a: '2',
      extra: true,
    });
    await expect(tool.parseInput({ name: 'add' })).resolves.toEqual({});
  });

  it.each([
    ['a z.object()', z.object({ a: z.number(), b: z.number() })],
    ['a Valibot schema', toStandardJsonSchema(v.object({ a: v.number(), b: v.number() }))],
    ['an ArkType schema', type({ a: 'number', b: 'number' })],
    ['a JSON Schema object', addJsonSchema],
  ])('validates with %s and reports each issue with its path', async (_name, inputSchema) => {
    const tool = addTool({ inputSchema });
    await expect(tool.parseInput({ name: 'add', arguments: { a: 2, b: 3 } })).resolves.toMatchObject({ a: 2, b: 3 });
    const issues = (await issuesOf(tool, { a: 'x', b: 3 })) as Array<{ path: unknown[]; message: string }>;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0].path).toEqual(['a']);
    expect(typeof issues[0].message).toBe('string');
  });

  it('awaits a Standard Schema that validates asynchronously', async () => {
    const asyncSchema = v.objectAsync({
      a: v.pipeAsync(
        v.number(),
        v.checkAsync(async (value) => value > 0, 'a must be positive'),
      ),
      b: v.number(),
    });
    const tool = addTool({ inputSchema: asyncSchema, inputJsonSchema: addJsonSchema });
    await expect(tool.parseInput({ name: 'add', arguments: { a: 1, b: 2 } })).resolves.toEqual({ a: 1, b: 2 });
    expect(await issuesOf(tool, { a: -1, b: 2 })).toEqual([{ path: ['a'], message: 'a must be positive' }]);
  });

  it('stops startup for a schema with no JSON Schema, naming the tool and the way out', async () => {
    const tool = addTool({ inputSchema: v.object({ a: v.number() }) });
    await expect(tool.ready).rejects.toThrow(EntrySchemaError);
    await expect(tool.ready).rejects.toThrow(/Tool "add": its inputSchema \(a valibot schema\) gives no JSON Schema/);
  });

  it('stops startup for arguments that are not an object', async () => {
    const tool = addTool({ inputSchema: type('string') });
    await expect(tool.ready).rejects.toThrow(/its inputSchema must describe an object/);
  });

  it('validates absent arguments of a non-Zod schema as an empty object', async () => {
    const tool = addTool({ inputSchema: type({ 'a?': 'number' }) });
    await expect(tool.parseInput({ name: 'add' })).resolves.toEqual({});
  });
});
